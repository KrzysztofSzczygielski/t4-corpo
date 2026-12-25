import { vi } from "vite-plus/test";

import { stubGlobal } from "./render";

type FromWorklet = Float32Array | number | "live" | "stopped";

class FakePort extends EventTarget {
  onmessage: ((event: MessageEvent<FromWorklet>) => void) | null = null;
  readonly received: string[] = [];
  private readonly isSilent: () => boolean;

  constructor(isSilent: () => boolean) {
    super();
    this.isSilent = isSilent;
  }

  postMessage(message: string) {
    this.received.push(message);
    if (message === "listen" && !this.isSilent()) this.send("live");
    if (message === "stop") this.send("stopped");
  }

  send(data: FromWorklet) {
    const event = new MessageEvent<FromWorklet>("message", { data });
    this.dispatchEvent(event);
    this.onmessage?.(event);
  }

  start() {}
  close() {}
}

/**
 * Stands in for the browser's microphone and audio graph. `silent` opens it like one behind a
 * remote desktop, which gives no sound until the test calls `sound`.
 */
export function fakeMicrophone({ silent = false } = {}) {
  const resources = new DisposableStack();
  const ports: FakePort[] = [];
  const stopTrack = vi.fn();
  const streams: MediaStream[] = [];
  let isSilent = silent;
  /** The stream that the browser would give for a new `getUserMedia` call. */
  const open = () => {
    const track = Object.assign(new EventTarget(), {
      enabled: true,
      stop: () => {
        stopTrack();
        Object.assign(stream, { active: false });
      },
    });
    const stream = {
      active: true,
      getTracks: () => [track],
      getAudioTracks: () => [track],
    } as unknown as MediaStream;
    streams.push(stream);
    return stream;
  };
  resources.use(
    stubGlobal(
      "AudioContext",
      class {
        audioWorklet = { addModule: async () => {} };
        createMediaStreamSource() {
          return { connect() {}, disconnect() {} };
        }
        resume = async () => {};
        close = async () => {};
      },
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port = new FakePort(() => isSilent);
        constructor() {
          ports.push(this.port);
        }
        connect() {}
        disconnect() {}
      },
    ),
  );
  const getUserMedia = resources.use(
    vi.spyOn(navigator.mediaDevices, "getUserMedia").mockImplementation(async () => open()),
  );
  return {
    open,
    streams,
    ports,
    stopTrack,
    getUserMedia,
    /** Audio of the newest recording. */
    feed: (data: Float32Array) => ports.at(-1)?.send(data),
    /** The microphone has woken up. */
    sound: () => {
      isSilent = false;
      for (const port of ports) if (port.received.includes("listen")) port.send("live");
    },
    [Symbol.dispose]: () => resources.dispose(),
  };
}

import { requestMicrophone } from "./requestMicrophone";
import workletUrl from "./pcmWorklet.ts?worker&url";

/** Longer than a microphone takes to give sound. One that is still silent then is just that. */
const SILENT_MICROPHONE_MS = 3_000;

/** The way from an open microphone to one recording. */
export type MicrophoneTap = {
  readonly node: AudioWorkletNode;
  /** From here on, sound is kept for the recording to start with. */
  readonly listen: () => void;
  /** Settles at the first sound since `listen`, or once it is clear that there is none. */
  readonly live: Promise<void>;
  readonly close: () => void;
};

/** A microphone that already listens for the recording that opened it. */
export type OpenMicrophone = Omit<MicrophoneTap, "listen"> & {
  readonly microphoneId: string;
  readonly stream: MediaStream;
};

export function closeStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

/** Settles like `request`, or rejects as soon as `signal` aborts. */
export function abortable<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = Promise.withResolvers<never>();
  signal.addEventListener("abort", () => aborted.reject(signal.reason), { once: true });
  if (signal.aborted) aborted.reject(signal.reason);
  return Promise.race([request, aborted.promise]);
}

export async function tapMicrophone(
  stream: MediaStream | Promise<MediaStream>,
): Promise<MicrophoneTap> {
  // Nothing is played, so where the browser allows it no speaker is opened, which takes longer.
  const context = new AudioContext({ sinkId: { type: "none" } } as AudioContextOptions);
  // Both only fail for a context that is closed already.
  const resume = () => void context.resume().catch(() => undefined);
  const close = () => void context.close().catch(() => undefined);
  try {
    const [media] = await Promise.all([stream, context.audioWorklet.addModule(workletUrl)]);
    const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
    const live = Promise.withResolvers<void>();
    let silence: ReturnType<typeof setTimeout> | undefined;
    node.port.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (data === "live") live.resolve();
    });
    node.port.start();
    const source = context.createMediaStreamSource(media);
    source.connect(node);
    // The processor emits silence, keeping the graph active without microphone playback.
    node.connect(context.destination);
    resume();
    return {
      node,
      live: live.promise,
      listen: () => {
        node.port.postMessage("listen", []);
        silence = setTimeout(live.resolve, SILENT_MICROPHONE_MS);
        // Where a page may not start audio by itself, the press that leads here lets it.
        resume();
      },
      close: () => {
        clearTimeout(silence);
        source.disconnect();
        node.disconnect();
        node.port.close();
        close();
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

export async function openMicrophone(
  microphoneId: string,
  signal: AbortSignal,
): Promise<OpenMicrophone> {
  // The browser's prompt can stay unanswered. A stream that comes after an abort is stopped there.
  const media = abortable(requestMicrophone(microphoneId, signal), signal);
  try {
    const { listen, ...tap } = await tapMicrophone(media);
    const stream = await media;
    listen();
    return {
      ...tap,
      microphoneId,
      stream,
      close: () => {
        tap.close();
        closeStream(stream);
      },
    };
  } catch (error) {
    void media.then(closeStream, () => undefined);
    throw error;
  }
}

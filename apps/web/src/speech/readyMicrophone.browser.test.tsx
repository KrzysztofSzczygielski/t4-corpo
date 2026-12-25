import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { fakeMicrophone } from "../../test/fakeMicrophone";
import { fakeTimers, render } from "../../test/render";
import { __setClientSettingsForTests } from "../hooks/useSettings";
import { createBrowserPcmCapture } from "./browserPcmCapture";
import { useReadyMicrophone } from "./readyMicrophone";

function Editor() {
  useReadyMicrophone(true);
  return null;
}

const saved = (settings: Partial<typeof DEFAULT_CLIENT_SETTINGS>) =>
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, ...settings });

/** A chat window in front, on a computer with these microphones. */
async function chatWindow({ ready = true, permission = "granted" } = {}) {
  await using resources = new AsyncDisposableStack();
  const microphone = resources.use(fakeMicrophone({ silent: true }));
  const devices = [
    { kind: "audioinput", deviceId: "default", label: "Default - Headset" },
    { kind: "audioinput", deviceId: "headset", label: "Headset" },
    { kind: "audioinput", deviceId: "desk", label: "Desk" },
  ];
  const listed = resources.use(
    vi
      .spyOn(navigator.mediaDevices, "enumerateDevices")
      .mockImplementation(async () => devices as MediaDeviceInfo[]),
  );
  const asked = resources.use(
    vi
      .spyOn(navigator.permissions, "query")
      .mockResolvedValue({ state: permission } as PermissionStatus),
  );
  let used = true;
  resources.use(vi.spyOn(document, "hasFocus").mockImplementation(() => used));
  const editor = resources.use(await (saved({ voiceMicrophoneReady: ready }), render(<Editor />)));
  resources.defer(async () => {
    // Turned off, it closes at once, so the next test starts without it.
    saved({});
    await editor.unmount();
    await vi.waitFor(() => expect(microphone.streams.every(({ active }) => !active)).toBe(true));
  });
  const owned = resources.move();
  return {
    microphone,
    devices,
    listed,
    asked,
    use: (next: boolean) => {
      used = next;
      window.dispatchEvent(new Event(next ? "focus" : "blur"));
    },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

const isHeard = (stream: MediaStream | undefined) =>
  stream?.getAudioTracks().some(({ enabled }) => enabled);

async function press(microphoneId = "") {
  const abort = new AbortController();
  const capture = createBrowserPcmCapture(
    { getMicrophoneId: () => microphoneId, onLevel() {}, onError() {} },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  await capture.transcriber.prepare({ signal: abort.signal });
  return { ...capture, started: capture.recorder.prepareToRecordAsync() };
}

it("keeps the microphone open but muted, and hears from the moment of the press", async () => {
  await using chat = await chatWindow();
  const { microphone } = chat;
  await vi.waitFor(() => expect(microphone.ports).toHaveLength(1));
  const [stream] = microphone.streams;
  expect(isHeard(stream)).toBe(false);
  expect(microphone.ports[0]?.received).toEqual([]);

  const recording = await press();
  expect(isHeard(stream)).toBe(true);
  expect(microphone.ports[0]?.received).toEqual(["listen"]);
  microphone.sound();
  await recording.started;
  recording.recorder.record();
  await recording.recorder.stop();
  expect(isHeard(stream)).toBe(false);

  // The same one is ready for the next recording.
  await vi.waitFor(() => expect(microphone.ports).toHaveLength(2));
  expect(microphone.getUserMedia).toHaveBeenCalledOnce();
  expect(microphone.stopTrack).not.toHaveBeenCalled();
});

it("leaves the microphone closed until the person turns it on and has allowed it", async () => {
  {
    await using chat = await chatWindow({ ready: false });
    chat.use(false);
    chat.use(true);
    expect(chat.asked).not.toHaveBeenCalled();
  }
  await using chat = await chatWindow({ permission: "prompt" });
  chat.use(false);
  chat.use(true);
  // One look at a time, so the first is over when the second begins.
  await vi.waitFor(() => expect(chat.asked).toHaveBeenCalledTimes(2));
  expect(chat.microphone.getUserMedia).not.toHaveBeenCalled();
});

it("closes the microphone some time after its window was left, but never under a recording", async () => {
  await using chat = await chatWindow();
  const { microphone } = chat;
  await vi.waitFor(() => expect(microphone.ports).toHaveLength(1));
  {
    using _timers = fakeTimers();
    chat.use(false);
    vi.advanceTimersByTime(10_000);
    chat.use(true);
    vi.advanceTimersByTime(10_000);
    expect(microphone.stopTrack).not.toHaveBeenCalled();
  }
  const recording = await press();
  microphone.sound();
  await recording.started;
  recording.recorder.record();
  {
    using _timers = fakeTimers();
    chat.use(false);
    vi.advanceTimersByTime(60_000);
    expect(microphone.stopTrack).not.toHaveBeenCalled();
  }
  await recording.recorder.stop();
  expect(microphone.stopTrack).toHaveBeenCalledOnce();

  chat.use(true);
  await vi.waitFor(() => expect(microphone.ports).toHaveLength(2));
  {
    using _timers = fakeTimers();
    chat.use(false);
    vi.advanceTimersByTime(15_000);
    expect(microphone.stopTrack).toHaveBeenCalledTimes(2);
  }
});

it("follows the microphone that a recording would use", async () => {
  await using chat = await chatWindow();
  const { microphone, devices } = chat;
  await vi.waitFor(() => expect(microphone.ports).toHaveLength(1));

  // A recording never waits for it: another microphone is opened for that recording.
  const recording = await press("desk");
  await vi.waitFor(() =>
    expect(microphone.getUserMedia).toHaveBeenLastCalledWith({
      audio: { deviceId: { exact: "desk" } },
    }),
  );
  microphone.sound();
  await recording.started;
  recording.cancelRecording();
  await vi.waitFor(() => expect(microphone.ports).toHaveLength(3));
  expect(microphone.streams.map(({ active }) => active)).toEqual([true, false]);

  // System default is another device now.
  devices[0] = { ...devices[0]!, label: "Default - Desk" };
  navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
  await vi.waitFor(() => expect(microphone.ports).toHaveLength(4));
  expect(microphone.streams.map(({ active }) => active)).toEqual([false, false, true]);
  // Opening a headset can change the devices too, which must not open it again without end.
  chat.listed.mockClear();
  for (let change = 0; change < 2; change++)
    navigator.mediaDevices.dispatchEvent(new Event("devicechange"));
  await vi.waitFor(() => expect(chat.listed.mock.calls.length).toBeGreaterThan(2));
  expect(microphone.streams).toHaveLength(3);
});

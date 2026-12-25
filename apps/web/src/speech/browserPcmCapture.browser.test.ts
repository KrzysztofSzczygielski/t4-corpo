import { expect, it, vi } from "vite-plus/test";

import { fakeMicrophone } from "../../test/fakeMicrophone";
import { fakeTimers } from "../../test/render";
import { createBrowserPcmCapture } from "./browserPcmCapture";
import { requestMicrophone } from "./requestMicrophone";

it("records from the chosen microphone, cancels an unanswered prompt, and stops a late stream", async () => {
  let grantPermission!: (media: MediaStream) => void;
  const permission = new Promise<MediaStream>((resolve) => {
    grantPermission = resolve;
  });
  using microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockReturnValue(permission);
  const capture = createBrowserPcmCapture(
    {
      getMicrophoneId: async () => "blue-yeti",
      onLevel: vi.fn(),
      onError: vi.fn(),
    },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  const abort = new AbortController();
  await capture.transcriber.prepare({ signal: abort.signal });
  const rejected = vi.fn();
  const preparing = capture.recorder.prepareToRecordAsync(abort.signal).catch(rejected);
  await vi.waitFor(() =>
    expect(microphone).toHaveBeenCalledExactlyOnceWith({
      audio: { deviceId: { exact: "blue-yeti" } },
    }),
  );
  abort.abort();
  const stop = vi.fn();
  try {
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith(abort.signal.reason));
  } finally {
    grantPermission({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await preparing;
  }
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
});

it("falls back to the system default when the saved microphone is gone, and reports other failures", async () => {
  const media = {} as MediaStream;
  using microphone = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockRejectedValueOnce(new DOMException("gone", "OverconstrainedError"))
    .mockResolvedValueOnce(media);
  await expect(requestMicrophone("blue-yeti")).resolves.toBe(media);
  expect(microphone).toHaveBeenLastCalledWith({ audio: true });

  const denied = new DOMException("denied", "NotAllowedError");
  microphone.mockRejectedValueOnce(denied);
  await expect(requestMicrophone("blue-yeti")).rejects.toBe(denied);
  expect(microphone).toHaveBeenCalledTimes(3);
});

const recording = async (abort: AbortController) => {
  const capture = createBrowserPcmCapture(
    { getMicrophoneId: () => "", onLevel() {}, onError() {} },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  await capture.transcriber.prepare({ signal: abort.signal });
  return capture;
};

it("does not begin a recording before the microphone gives sound", async () => {
  using microphone = fakeMicrophone({ silent: true });
  const abort = new AbortController();
  const capture = await recording(abort);
  const ready = vi.fn();
  const preparing = capture.recorder.prepareToRecordAsync().then(ready);
  await vi.waitFor(() => expect(microphone.ports[0]?.received).toEqual(["listen"]));
  expect(ready).not.toHaveBeenCalled();
  microphone.sound();
  await preparing;
  capture.recorder.record();
  expect(microphone.ports[0]?.received).toEqual(["listen", "start"]);
  capture.cancelRecording();
  expect(microphone.stopTrack).toHaveBeenCalledOnce();
});

it("records a microphone that stays silent, and gives up waiting for it when cancelled", async () => {
  using microphone = fakeMicrophone({ silent: true });
  const abort = new AbortController();
  const silent = await recording(abort);
  {
    using _timers = fakeTimers();
    const ready = vi.fn();
    const preparing = silent.recorder.prepareToRecordAsync().then(ready);
    // The slowest microphone took two seconds.
    await vi.advanceTimersByTimeAsync(2_500);
    expect(ready).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await preparing;
  }
  silent.cancelRecording();

  const cancelled = await recording(abort);
  const preparing = cancelled.recorder.prepareToRecordAsync();
  await vi.waitFor(() => expect(microphone.ports).toHaveLength(2));
  abort.abort();
  await expect(preparing).rejects.toBe(abort.signal.reason);
  expect(microphone.stopTrack).toHaveBeenCalledTimes(2);
});

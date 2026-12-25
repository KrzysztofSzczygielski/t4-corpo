import { expect, it, vi } from "vite-plus/test";

class Worklet {
  readonly port = {
    onmessage: null as ((event: { data: string }) => void) | null,
    postMessage: vi.fn<(data: unknown) => void>(),
  };
  process(_inputs: Float32Array[][]): boolean {
    return true;
  }
}
type Processor = new (options?: { processorOptions: { meterOnly: boolean } }) => Worklet;

/** The processor as the audio thread runs it, whose globals stay until the test ends. */
async function audioThread(sampleRate: number) {
  using globals = new DisposableStack();
  const setGlobal = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    globals.defer(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  let Processor!: Processor;
  setGlobal("sampleRate", sampleRate);
  setGlobal("AudioWorkletProcessor", Worklet);
  setGlobal("registerProcessor", (_name: string, registered: Processor) => {
    Processor = registered;
  });
  vi.resetModules();
  await import("./pcmWorklet");
  const installed = globals.move();
  return { Processor, [Symbol.dispose]: () => installed.dispose() };
}

it("meters microphone-only capture like transcription without emitting PCM", async () => {
  using thread = await audioThread(48_000);
  const { Processor } = thread;
  const transcription = new Processor();
  const microphone = new Processor({ processorOptions: { meterOnly: true } });
  transcription.port.onmessage?.({ data: "start" });
  microphone.port.onmessage?.({ data: "start" });
  const feed = (samples: Float32Array) => {
    transcription.process([[samples]]);
    microphone.process([[samples]]);
  };
  const levels = (processor: Worklet) =>
    processor.port.postMessage.mock.calls
      .map(([data]) => data)
      .filter((data) => typeof data === "number");

  feed(new Float32Array(2_399).fill(0.1));
  expect(levels(microphone)).toHaveLength(0);
  feed(new Float32Array(1).fill(0.1));
  expect(levels(microphone)).toHaveLength(1);
  feed(new Float32Array(48_000).fill(0.25));
  feed(new Float32Array(2_400));

  const measured = levels(microphone);
  expect(measured).toEqual(levels(transcription));
  expect(measured).toHaveLength(22);
  expect(measured[0]).toBeGreaterThan(0);
  expect(measured[0]).toBeLessThan(0.4);
  expect(measured.at(-1)).toBeGreaterThan(0);
  expect(measured.at(-1)).toBeLessThan(measured.at(-2)!);
  expect(
    transcription.port.postMessage.mock.calls.some(([data]) => data instanceof Float32Array),
  ).toBe(true);
  expect(microphone.port.postMessage.mock.calls.every(([data]) => typeof data === "number")).toBe(
    true,
  );
  microphone.port.onmessage?.({ data: "stop" });
  expect(microphone.port.postMessage).toHaveBeenLastCalledWith("stopped");
});

it("starts a recording with all that was heard since the microphone's first sound", async () => {
  using thread = await audioThread(16_000);
  const capture = new thread.Processor();
  const sent = () => capture.port.postMessage.mock.calls.map(([data]) => data);
  const heard = () =>
    sent()
      .filter((data) => data instanceof Float32Array)
      .flatMap((pcm) => [...pcm]);
  const hear = (level: number) => capture.process([[new Float32Array(800).fill(level)]]);

  hear(0.5);
  capture.port.onmessage?.({ data: "listen" });
  // Digital silence is a microphone that is still opening; a quiet room is never this quiet.
  hear(0);
  expect(sent()).toEqual([]);
  for (const level of [0.25, 0, 0.125]) hear(level);
  expect(sent()).toEqual(["live"]);

  capture.port.onmessage?.({ data: "start" });
  hear(0.0625);
  capture.port.onmessage?.({ data: "stop" });
  expect(heard()).toEqual(
    [0.25, 0, 0.125, 0.0625].flatMap((level) => Array.from({ length: 800 }, () => level)),
  );
  expect(sent().at(-1)).toBe("stopped");
  // Nothing keeps a finished processor alive.
  expect(hear(0.5)).toBe(false);
});

it("records silence once started, though the microphone never gave a sound", async () => {
  using thread = await audioThread(16_000);
  const capture = new thread.Processor();
  capture.port.onmessage?.({ data: "listen" });
  capture.process([[new Float32Array(1_600)]]);
  capture.port.onmessage?.({ data: "start" });
  capture.process([[new Float32Array(1_600)]]);
  const pcm = capture.port.postMessage.mock.calls
    .map(([data]) => data)
    .filter((data) => data instanceof Float32Array);
  expect(pcm).toEqual([new Float32Array(1_600)]);
});

import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { openStreamedAudio } from "./streamedAudio";

// A silent mono MP3 frame at 64 kbit/s and 44.1 kHz: 26 ms in 208 bytes.
const FRAME = Uint8Array.from({ length: 208 }, (_, at) => [0xff, 0xfb, 0x50, 0xc4][at] ?? 0);
const FRAME_SECONDS = 1152 / 44_100;
const silence = (frames: number) => {
  const bytes = new Uint8Array(frames * FRAME.length);
  for (let frame = 0; frame < frames; frame++) bytes.set(FRAME, frame * FRAME.length);
  return bytes;
};

/** An element that will play speech whose bytes arrive when the test sends them. */
async function player() {
  // Browsers play sound only once the page was used.
  await userEvent.click(document.body);
  let arriving: ReadableStreamDefaultController<Uint8Array> | undefined;
  const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    const body = new ReadableStream<Uint8Array>({ start: (stream) => void (arriving = stream) });
    init?.signal?.addEventListener("abort", () => arriving?.error(init.signal?.reason));
    return new Response(body);
  });
  const audio = new Audio();
  audio.muted = true;
  const stream = openStreamedAudio(audio, "http://127.0.0.1/speech.mp3");
  const ended = new Promise<string>((resolve) => {
    for (const type of ["ended", "error"]) audio.addEventListener(type, () => resolve(type));
  });
  const speech = async () => {
    await vi.waitFor(() => expect(arriving).toBeDefined());
    return arriving!;
  };
  const dispose = () => {
    audio.pause();
    stream.close();
    fetched.mockRestore();
  };
  return { audio, stream, ended, speech, fetched, [Symbol.dispose]: dispose };
}

describe("openStreamedAudio", () => {
  it("plays a line shorter than a browser's download block before the next one arrives", async () => {
    using speaking = await player();
    const { audio, ended, speech } = speaking;
    const started = audio.play();
    const arriving = await speech();
    // Less than the 32 KiB an element that loads its own address waits for.
    arriving.enqueue(silence(40));
    await started;
    await vi.waitFor(() => expect(audio.currentTime).toBeGreaterThan(0.3));

    // A part may end inside a frame.
    const rest = silence(40);
    arriving.enqueue(rest.slice(0, 1000));
    arriving.enqueue(rest.slice(1000));
    arriving.close();
    expect(await ended).toBe("ended");
    expect(audio.duration).toBeCloseTo(80 * FRAME_SECONDS, 2);
  });

  it("can move within what has arrived", async () => {
    using speaking = await player();
    const { audio, stream, speech } = speaking;
    const started = audio.play();
    (await speech()).enqueue(silence(200));
    await started;
    await vi.waitFor(() => expect(stream.seekable().length).toBe(1));
    expect(stream.seekable().start(0)).toBe(0);
    expect(stream.seekable().end(0)).toBeCloseTo(200 * FRAME_SECONDS, 2);
    audio.currentTime = 4;
    await vi.waitFor(() => expect(audio.currentTime).toBeGreaterThan(4.1));
  });

  it("fails when the speech is cut off, rather than ending as if it were whole", async () => {
    using speaking = await player();
    const { audio, ended, speech } = speaking;
    const started = audio.play();
    const arriving = await speech();
    arriving.enqueue(silence(40));
    await started;
    arriving.error(new TypeError("network error"));
    expect(await ended).toBe("error");
  });

  it("stops loading once closed", async () => {
    using speaking = await player();
    const { stream, speech, fetched } = speaking;
    await speech();
    stream.close();
    expect(fetched.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });
});

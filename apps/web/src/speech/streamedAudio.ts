const MP3 = "audio/mpeg";

/** Whether this browser plays MP3 handed to it piece by piece; Safari on a phone does not. */
const playsPieces = () => typeof MediaSource !== "undefined" && MediaSource.isTypeSupported(MP3);

const next = (target: EventTarget, type: string, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const settle = () => {
      target.removeEventListener(type, settle);
      signal.removeEventListener("abort", settle);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    };
    target.addEventListener(type, settle);
    signal.addEventListener("abort", settle);
  });

/** Hands `source` the MP3 at `url` as it arrives. */
async function feed(
  source: MediaSource,
  audio: HTMLAudioElement,
  url: string,
  signal: AbortSignal,
) {
  const buffer = source.addSourceBuffer(MP3);
  const response = await fetch(url, { signal });
  if (!response.ok || !response.body) throw new Error("The speech is not available.");
  const reader = response.body.getReader();
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    for (let taken = false; !taken;) {
      try {
        buffer.appendBuffer(part.value);
        taken = true;
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== "QuotaExceededError") throw error;
        // Full of speech not heard yet; the browser makes room once more of it has played.
        await next(audio, "timeupdate", signal);
      }
    }
    if (buffer.updating) await next(buffer, "updateend", signal);
  }
  if (source.readyState === "open") source.endOfStream();
}

/**
 * Points `audio` at the MP3 at `url`, which plays from its first bytes while the rest is still
 * being made. An element that loads the address itself gets 32 KiB at a time in Chromium, four
 * seconds of speech: its first line waits for the second, and then each for the one after it.
 */
export function openStreamedAudio(audio: HTMLAudioElement, url: string) {
  if (!playsPieces()) {
    audio.src = url;
    return { seekable: () => audio.seekable, close: () => {} };
  }
  const closing = new AbortController();
  const source = new MediaSource();
  const address = URL.createObjectURL(source);
  source.addEventListener(
    "sourceopen",
    () => {
      URL.revokeObjectURL(address);
      feed(source, audio, url, closing.signal).catch(() => {
        // Speech cut off midway must fail the player rather than end as if complete.
        if (!closing.signal.aborted && source.readyState === "open") source.endOfStream("network");
      });
    },
    { once: true, signal: closing.signal },
  );
  audio.src = address;
  return {
    /** What the element can move to now. What it dropped to make room has to be opened again. */
    seekable: () => audio.buffered,
    close: () => {
      closing.abort();
      URL.revokeObjectURL(address);
    },
  };
}

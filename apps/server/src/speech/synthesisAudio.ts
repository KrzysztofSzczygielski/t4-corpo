// oxlint-disable effecttsgo/node-builtin-import -- lamejs loads from disk outside the bundle.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

// lamejs stays external, and single-executables cannot import disk packages. Its `require`
// entry is an IIFE that exports nothing, so import its ES module by path instead.
let lamejs: Promise<typeof import("@breezystack/lamejs")> | undefined;
const loadLamejs = () =>
  (lamejs ??= (async () => {
    const packagePath = NodeModule.findPackageJSON("@breezystack/lamejs", import.meta.url);
    if (!packagePath) throw new Error("The MP3 encoder package is unavailable.");
    const { module } = JSON.parse(await NodeFSP.readFile(packagePath, "utf8"));
    const entry = NodePath.join(NodePath.dirname(packagePath), module);
    return import(NodeURL.pathToFileURL(entry).href);
  })());

export const MAX_SYNTHESIS_BYTES = 32 * 1024 * 1024;

/**
 * The lowest bitrate at which LAME keeps the input rate: lamejs's resampler turns speech into
 * near-silence. Self-contained so the synthesis worker can inline it with `toString()`.
 */
export function mp3Kbps(sampleRate: number) {
  return sampleRate > 32000 ? 64 : 48;
}
/**
 * The sentences of `text`'s lines, and where each sits in `text`. Each is spoken and timed on its
 * own, so its first audio comes sooner and its words are timed once it is said, not its paragraph.
 */
export function speechSentenceSpans(text: string) {
  const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });
  return [...text.matchAll(/[^\n]+/g)].flatMap((line) =>
    [...sentences.segment(line[0])].flatMap(({ segment, index }) => {
      const sentence = segment.trim();
      const start = line.index + index + segment.length - segment.trimStart().length;
      return sentence ? [{ text: sentence, start, end: start + sentence.length }] : [];
    }),
  );
}

/**
 * Halves `text` that a model refused as too long, as Kokoro's reference pipeline does: at a
 * sentence end, else clause, comma, or space, before the middle. Text with no break, such as
 * unpunctuated Chinese, is halved between characters. Self-contained so the worker can inline it.
 */
export function splitAtPunctuation(text: string) {
  const middle = Math.floor(text.length / 2);
  for (const marks of [/[!.?…]\s|[。！？]/g, /[:;]\s|[：；]/g, /[,—]\s|[，、]/g, /\s/g]) {
    const breaks = [...text.matchAll(marks)].map((match) => match.index + match[0].length);
    const at = breaks.filter((index) => index <= middle).at(-1) ?? breaks[0];
    if (at !== undefined && at > 0 && at < text.length) return [text.slice(0, at), text.slice(at)];
  }
  const characters = Array.from(text);
  if (characters.length < 2) return undefined;
  const half = Math.floor(characters.length / 2);
  return [characters.slice(0, half).join(""), characters.slice(half).join("")];
}

// Supertonic's reference text preprocessing (supertone-inc/supertonic `py/helper.py`), plus the low
// quotes it forgets: its indexer has no entry for emoji and some symbols, and rejects the whole
// text over one.
const SUPERTONIC_EMOJI =
  /[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]|\u{FE0F}|\u{200D}/gu;
const SUPERTONIC_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/[–‑—]/g, "-"],
  [/_/g, " "],
  [/[“”„]/g, '"'],
  [/[‘’‚´`]/g, "'"],
  [/[[\]|/#→←]/g, " "],
  [/[♥☆♡©\\]/g, ""],
  [/@/g, " at "],
  [/\be\.g\.,/g, "for example,"],
  [/\bi\.e\.,/g, "that is,"],
];

/** Text Supertonic can speak, cleaned the way its reference implementation cleans it. */
export function supertonicText(text: string) {
  let cleaned = text.normalize("NFKD").replace(SUPERTONIC_EMOJI, "");
  for (const [pattern, replacement] of SUPERTONIC_REPLACEMENTS)
    cleaned = cleaned.replace(pattern, replacement);
  return cleaned
    .split("\n")
    .map((line) =>
      line
        .replace(/\s+([,.!?;:'])/g, "$1")
        .replace(/[ \t]+/g, " ")
        .trim(),
    )
    .join("\n");
}

// A shorter opening is over before the line after it is made.
const OPENING_MIN_CHARS = 12;
const OPENING_MAX_CHARS = 70;
const LINE_MAX_CHARS = 200;

/**
 * Shortens what must be synthesized before anything is heard: the first line ends at its first
 * clause break, and very long lines are halved at punctuation.
 */
export function quickStartSpans(
  lines: ReadonlyArray<{ readonly text: string; readonly start: number; readonly end: number }>,
) {
  type Line = (typeof lines)[number];
  const cut = (line: Line, at: number): Line[] =>
    [line.text.slice(0, at), line.text.slice(at)].flatMap((part, index) => {
      const text = part.trim();
      const start = line.start + (index ? at : 0) + part.length - part.trimStart().length;
      return text ? [{ text, start, end: start + text.length }] : [];
    });
  const halve = (line: Line): Line[] => {
    const at = line.text.length > LINE_MAX_CHARS && splitAtPunctuation(line.text)?.[0]?.length;
    return at ? cut(line, at).flatMap(halve) : [line];
  };
  const [first, ...rest] = lines;
  if (!first) return [];
  const opening = [...first.text.matchAll(/[,;:–—]\s/g)]
    .map((match) => match.index + 1)
    .find((at) => at >= OPENING_MIN_CHARS);
  const start =
    opening !== undefined && opening <= OPENING_MAX_CHARS ? cut(first, opening) : [first];
  return [...start, ...rest].flatMap(halve);
}

// Seconds from the last sound of a line to the first of the next, before any playback speed.
const CLAUSE_PAUSE = 0.12;
const SENTENCE_PAUSE = 0.4;
const PARAGRAPH_PAUSE = 0.65;

/** How long to pause after each of `lines`, by what ends it in `text`: a clause, sentence, or paragraph. */
export function linePauses<
  Line extends { readonly text: string; readonly start: number; readonly end: number },
>(text: string, lines: ReadonlyArray<Line>) {
  return lines.map((line, index) => {
    const next = lines[index + 1];
    const pause = !next
      ? CLAUSE_PAUSE
      : text.slice(line.end, next.start).includes("\n")
        ? PARAGRAPH_PAUSE
        : /[.!?…。！？]["'”’»)\]]*$/u.test(line.text)
          ? SENTENCE_PAUSE
          : CLAUSE_PAUSE;
    return { ...line, pause };
  });
}

/**
 * `samples` without the silence a model leaves around the line it speaks, which adds up to over a
 * second between sentences. Quiet endings, such as a final "ć" or "s", are kept and fade out.
 * Self-contained so the synthesis worker can inline it with `toString()`.
 */
export function trimSilence(samples: Float32Array, sampleRate: number, channels: number) {
  const hop = Math.max(1, Math.round(sampleRate * 0.005)) * channels;
  const levels: number[] = [];
  for (let at = 0; at < samples.length; at += hop) {
    const end = Math.min(at + hop, samples.length);
    let energy = 0;
    for (let index = at; index < end; index++) energy += samples[index]! * samples[index]!;
    levels.push(Math.sqrt(energy / (end - at)));
  }
  const loud = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.9)] ?? 0;
  // 46 dB under the voice: quieter than its softest consonants, louder than the model's silence.
  const floor = loud * 0.005;
  const first = levels.findIndex((level) => level > floor);
  if (first === -1) return samples;
  const last = levels.findLastIndex((level) => level > floor);
  const margin = Math.round(sampleRate * 0.02) * channels;
  const start = Math.max(0, first * hop - margin);
  const spokenEnd = Math.min(samples.length, (last + 1) * hop);
  const end = Math.min(samples.length, spokenEnd + margin * 2);
  const kept = samples.slice(start, end);
  const fade = end - spokenEnd;
  for (let index = 0; index < fade; index++)
    kept[kept.length - 1 - index]! *= Math.floor(index / channels) / (fade / channels);
  return kept;
}

const MP3_SAMPLE_RATES = [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000];
// About half a second at 44.1 kHz, which encodes in about 15 ms.
export const ENCODE_SLICE_SAMPLES = 1152 * 20;
// Enough to play while the slice after it is encoded, even at twice the speed.
export const FIRST_SLICE_SAMPLES = 1152 * 8;

/**
 * Downmixes to mono 16-bit PCM, clipping out-of-range and non-finite samples.
 * Self-contained so the synthesis worker can inline it with `toString()`.
 */
export function pcm16Mono(samples: Float32Array, channels: number) {
  const pcm = new Int16Array(Math.floor(samples.length / channels));
  for (let frame = 0; frame < pcm.length; frame++) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel++)
      sum += samples[frame * channels + channel]!;
    const sample = Math.max(-1, Math.min(1, sum / channels || 0));
    pcm[frame] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return pcm;
}

/** Whether `encodeMp3` takes this little-endian 16-bit PCM. */
function isEncodablePcm(pcm: Uint8Array, rate: number, channels: number) {
  return (
    MP3_SAMPLE_RATES.includes(rate) &&
    (channels === 1 || channels === 2) &&
    pcm.length > 0 &&
    pcm.length % (channels * 2) === 0 &&
    pcm.length <= MAX_SYNTHESIS_BYTES
  );
}

/** Whether MP3 can carry PCM at this rate and channel count unchanged. */
/**
 * The samples of a 16-bit PCM WAV, such as a voice clip. The synthesis worker inlines it, so it
 * references nothing outside itself.
 */
export function wavAudio(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let channels = 0;
  let sampleRate = 0;
  let bits = 0;
  for (let at = 12; at + 8 <= bytes.length;) {
    const id = String.fromCharCode(...bytes.subarray(at, at + 4));
    const size = view.getUint32(at + 4, true);
    if (id === "fmt ") {
      channels = view.getUint16(at + 10, true);
      sampleRate = view.getUint32(at + 12, true);
      bits = view.getUint16(at + 22, true);
    } else if (id === "data") {
      if (bits !== 16 || !channels) throw new Error("Voice clips must be 16-bit PCM WAV.");
      const samples = new Float32Array(Math.floor(Math.min(size, bytes.length - at - 8) / 2));
      for (let index = 0; index < samples.length; index++)
        samples[index] = view.getInt16(at + 8 + index * 2, true) / 0x8000;
      return { samples, sampleRate, channels };
    }
    at += 8 + size + (size & 1);
  }
  throw new Error("The voice clip has no audio.");
}

/**
 * Turns down peaks above `ceiling` smoothly instead of clipping them, which sounds like a pop.
 * Several local models overshoot full scale, most of all at the start of a call. It holds back
 * the last few milliseconds of each part to see the peaks ahead, so call `flush` after the last
 * part of a reply. The synthesis worker inlines it, so it references nothing outside itself.
 */
export function peakLimiter(sampleRate: number, channels: number, ceiling = 0.89) {
  const span = Math.max(1, Math.round(sampleRate * 0.005));
  const release = 1 - Math.exp(-1 / (sampleRate * 0.15));
  // Starts with a span of silence, so even a peak at the very start ramps down in time.
  let held = new Float32Array(span * channels);
  // The targets of the last frames out, so a ramp continues across parts.
  const recent = new Float32Array(span).fill(1);
  let gain = 1;
  const run = (input: Float32Array, final: boolean) => {
    const samples = new Float32Array(held.length + input.length);
    samples.set(held);
    samples.set(input, held.length);
    const frames = Math.floor(samples.length / channels);
    const ready = final ? frames : Math.max(0, frames - span);
    const needed = new Float32Array(frames);
    for (let frame = 0; frame < frames; frame++) {
      let peak = 0;
      for (let channel = 0; channel < channels; channel++)
        peak = Math.max(peak, Math.abs(samples[frame * channels + channel]! || 0));
      needed[frame] = peak > ceiling ? ceiling / peak : 1;
    }
    // Each frame's target is the lowest gain due within the next span; averaging the targets
    // over the last span ramps the gain down to each peak's by the time the peak plays.
    const ahead = new Float32Array(frames);
    const deque = new Int32Array(frames);
    let head = 0;
    let tail = 0;
    for (let frame = frames - 1; frame >= 0; frame--) {
      while (tail > head && needed[deque[tail - 1]!]! >= needed[frame]!) tail--;
      deque[tail++] = frame;
      if (deque[head]! >= frame + span) head++;
      ahead[frame] = needed[deque[head]!]!;
    }
    let sum = 0;
    for (const target of recent) sum += target;
    const out = new Float32Array(ready * channels);
    for (let frame = 0; frame < ready; frame++) {
      sum += ahead[frame]! - (frame < span ? recent[frame]! : ahead[frame - span]!);
      const ramp = sum / span;
      gain = ramp < gain ? ramp : gain + (ramp - gain) * release;
      for (let channel = 0; channel < channels; channel++)
        out[frame * channels + channel] = samples[frame * channels + channel]! * gain;
    }
    if (ready >= span) recent.set(ahead.subarray(ready - span, ready));
    else recent.copyWithin(0, ready).set(ahead.subarray(0, ready), span - ready);
    held = samples.slice(ready * channels);
    return out;
  };
  return {
    limit: (samples: Float32Array) => run(samples, false),
    flush: () => run(new Float32Array(0), true),
  };
}

export function isEncodableFormat(rate: number, channels: number) {
  return MP3_SAMPLE_RATES.includes(rate) && (channels === 1 || channels === 2);
}

/**
 * Encodes little-endian 16-bit PCM to MP3 as it arrives, so audio plays before the provider
 * finishes. Network chunks can split a sample or frame; the remainder waits for the next one.
 */
export async function streamingMp3Encoder(rate: number, channels: number) {
  const { Mp3Encoder } = await loadLamejs();
  const encoder = new Mp3Encoder(1, rate, mp3Kbps(rate));
  const frame = channels * 2;
  let pending = new Uint8Array(0);
  return {
    /** The mono samples of whole frames received so far, and their MP3. */
    push: (bytes: Uint8Array) => {
      const joined = pending.length ? concat([pending, bytes]) : bytes;
      const whole = joined.length - (joined.length % frame);
      pending = joined.slice(whole);
      const pcm = monoPcm16(joined.subarray(0, whole), channels);
      const parts: Uint8Array[] = [];
      for (let start = 0; start < pcm.length; start += ENCODE_SLICE_SAMPLES)
        parts.push(encoder.encodeBuffer(pcm.subarray(start, start + ENCODE_SLICE_SAMPLES)));
      return { pcm, mp3: concat(parts) };
    },
    flush: () => concat([encoder.flush()]),
  };
}

/** Little-endian 16-bit PCM bytes as mono samples. */
function monoPcm16(pcm: Uint8Array, channels: number) {
  if (channels === 1) {
    const sampleCount = Math.floor(pcm.byteLength / 2);
    if (pcm.byteOffset % 2 === 0) return new Int16Array(pcm.buffer, pcm.byteOffset, sampleCount);
    const aligned = new Uint8Array(sampleCount * 2);
    aligned.set(pcm.subarray(0, sampleCount * 2));
    return new Int16Array(aligned.buffer);
  }
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const samples = new Float32Array(Math.floor(pcm.length / 2));
  for (let index = 0; index < samples.length; index++)
    samples[index] = view.getInt16(index * 2, true) / 0x8000;
  return pcm16Mono(samples, channels);
}

/** Encodes little-endian 16-bit PCM to MP3 in slices, so a long clip never holds the event loop. */
export function encodeMp3(
  pcm: Uint8Array,
  rate: number,
  channels = 1,
): Stream.Stream<Uint8Array, Error> {
  if (!isEncodablePcm(pcm, rate, channels)) return Stream.fail(new Error("Invalid speech audio."));
  const mono = monoPcm16(pcm, channels);
  const slices = Math.ceil(mono.length / ENCODE_SLICE_SAMPLES);
  // A missing encoder package is a packaging defect, not a recoverable failure.
  return Effect.promise(loadLamejs).pipe(
    Effect.map(({ Mp3Encoder }) => {
      const encoder = new Mp3Encoder(1, rate, mp3Kbps(rate));
      return Stream.range(0, slices - 1).pipe(
        Stream.mapEffect((slice) =>
          Effect.sync(() => {
            const start = slice * ENCODE_SLICE_SAMPLES;
            const parts = [
              encoder.encodeBuffer(mono.subarray(start, start + ENCODE_SLICE_SAMPLES)),
            ];
            if (slice === slices - 1) parts.push(encoder.flush());
            return concat(parts);
          }).pipe(Effect.tap(() => Effect.yieldNow)),
        ),
      );
    }),
    Stream.unwrap,
    Stream.filter((bytes) => bytes.length > 0),
  );
}

// lamejs returns Int8Array despite its types; copying into Uint8Array keeps byte values unsigned.
function concat(parts: readonly Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

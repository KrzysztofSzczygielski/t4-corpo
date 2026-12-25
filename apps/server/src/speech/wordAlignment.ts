import type { SpeechSynthesisWord } from "@t3tools/contracts";

/** The whitespace-separated words of `text`, as UTF-16 offsets. */
export function textWords(text: string) {
  const words: Array<{ start: number; end: number }> = [];
  const pattern = /\S+/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    words.push({ start: match.index, end: pattern.lastIndex });
  }
  return words;
}

/** Rough length of a word in speech: letter pairs that spell one sound count once, vowels more. */
function spokenWeight(word: string) {
  const sounds = word
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]/gu, "")
    .replace(/sz|cz|rz|ch|dz|th/g, "x")
    .replace(/i(?=[aeou])/g, "");
  return sounds.length + (sounds.match(/[aeiouy]/g)?.length ?? 0) * 0.6 + 0.4;
}

const SOUND_FRAME_SECONDS = 0.01;
// Shorter gaps are closed consonants inside words, not pauses.
const PAUSE_FRAMES = 12;

/** The 10 ms frames of `pcm` that carry speech, pauses and silent edges left out. */
function voicedFrames(pcm: Int16Array, rate: number) {
  const hop = Math.max(1, Math.round(rate * SOUND_FRAME_SECONDS));
  const loudness: number[] = [];
  for (let at = 0; at + hop <= pcm.length; at += hop) {
    let energy = 0;
    for (let index = at; index < at + hop; index++) energy += pcm[index]! * pcm[index]!;
    loudness.push(Math.sqrt(energy / hop));
  }
  const loud = [...loudness].sort((a, b) => a - b)[Math.floor(loudness.length * 0.9)] ?? 0;
  if (loud === 0) return [];
  const frames: number[] = [];
  loudness.forEach((level, frame) => {
    if (level <= loud * 0.04) return;
    const last = frames.at(-1);
    if (last !== undefined && frame - last <= PAUSE_FRAMES)
      for (let filled = last + 1; filled < frame; filled++) frames.push(filled);
    frames.push(frame);
  });
  return frames;
}

/**
 * Times `words` from the sound of the one sentence `pcm` speaks: each gets a share of the time
 * that carries speech, so pauses fall between words. Takes milliseconds, where aligning takes
 * about as long as making the speech did.
 */
export function timeWordsBySound(
  text: string,
  words: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  pcm: Int16Array,
  rate: number,
  startSeconds: number,
): SpeechSynthesisWord[] {
  const frames = voicedFrames(pcm, rate);
  if (!frames.length)
    return estimateWords(text, words, startSeconds, startSeconds + pcm.length / rate);
  const weights = words.map(({ start, end }) => spokenWeight(text.slice(start, end)));
  const total = weights.reduce((sum, weight) => sum + weight, 0) || 1;
  const frameAt = (share: number) =>
    frames[Math.min(frames.length - 1, Math.floor(share * frames.length))]!;
  let elapsed = 0;
  return words.map((word, index) => {
    const start = frameAt(elapsed / total);
    elapsed += weights[index]!;
    const last = Math.max(0, Math.ceil((elapsed / total) * frames.length) - 1);
    const end = Math.max(start, frames[Math.min(frames.length - 1, last)]!) + 1;
    return {
      ...word,
      startSeconds: startSeconds + start * SOUND_FRAME_SECONDS,
      endSeconds: startSeconds + end * SOUND_FRAME_SECONDS,
    };
  });
}

/**
 * Spreads words over `durationSeconds` by length, with longer pauses after punctuation. The
 * fallback when no word timings exist for a stretch of audio.
 */
export function estimateWords(
  text: string,
  words: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  startSeconds: number,
  endSeconds: number,
): SpeechSynthesisWord[] {
  const weights = words.map(({ start, end }) => {
    const word = text.slice(start, end);
    return (
      word.length + 1 + (/[.!?。！？]$/u.test(word) ? 4 : /[,;:，、；：]$/u.test(word) ? 2 : 0)
    );
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0) || 1;
  const span = Math.max(endSeconds - startSeconds, 0);
  let elapsed = 0;
  return words.map((word, index) => {
    const start = startSeconds + (elapsed / total) * span;
    elapsed += weights[index]!;
    return { ...word, startSeconds: start, endSeconds: startSeconds + (elapsed / total) * span };
  });
}

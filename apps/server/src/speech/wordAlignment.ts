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

const FRAME_SECONDS = 0.01;

/**
 * How kinds of speech sounds look in 10 ms frames, each as a mean and a spread: loudness in dB
 * against the voice's loud parts, the frequency its energy centers on in Hz with a spread in
 * octaves, and length in frames with a spread in e-folds. Fitted to local voices, and coarse
 * enough to hold for any voice.
 */
const SOUNDS = {
  vowel: { level: [-4, 6], hertz: [776, 0.6], length: [8, 0.45] },
  nasal: { level: [-1.5, 7], hertz: [315, 0.7], length: [7, 0.45] },
  liquid: { level: [-9, 6], hertz: [676, 0.6], length: [6, 0.45] },
  buzz: { level: [-14, 7], hertz: [1260, 1], length: [7, 0.45] },
  hiss: { level: [-14, 6], hertz: [4700, 0.6], length: [10, 0.4] },
  affricate: { level: [-18, 9], hertz: [4100, 1], length: [10, 0.4] },
  breath: { level: [-20, 7], hertz: [2050, 1], length: [8, 0.45] },
  stop: { level: [-26, 10], hertz: [1450, 1.2], length: [8, 0.45] },
  voicedStop: { level: [-18, 8], hertz: [724, 0.9], length: [7, 0.45] },
  // A digit, or a letter of another alphabet, whose sound its spelling does not tell.
  unknown: { level: [-10, 12], hertz: [1260, 1.6], length: [9, 0.7] },
  silence: { level: [-50, 8], hertz: [776, 1], length: [20, 1] },
} as const;
type Sound = keyof typeof SOUNDS;

const LETTER_PAIRS: Readonly<Record<string, Sound>> = {
  sz: "hiss",
  sh: "hiss",
  cz: "affricate",
  dz: "affricate",
  rz: "buzz",
  ch: "breath",
  th: "breath",
  ph: "breath",
  ck: "stop",
};
const LETTERS: Readonly<Record<string, Sound>> = Object.fromEntries(
  (
    [
      ["vowel", "aeiouy"],
      ["nasal", "mn"],
      ["liquid", "lrjł"],
      ["buzz", "zvw"],
      ["hiss", "sß"],
      ["affricate", "c"],
      ["breath", "fh"],
      ["stop", "ptkq"],
      ["voicedStop", "bdg"],
    ] as const
  ).flatMap(([sound, letters]) => Array.from(letters, (letter) => [letter, sound])),
);
/** Sounds in the name of a digit, on average: "7" is "seven", "248" three or more words. */
const DIGIT_SOUNDS = 5;

/** The sounds `word` spells, roughly; none for a word of symbols, such as a dash. */
function wordSounds(word: string) {
  let letters = word
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]/gu, "")
    // Polish and Romance languages spell a soft consonant with an "i" that is not heard.
    .replace(/(?<=[^aeiouy])i(?=[aeou])/g, "")
    .replace(/x/g, "ks");
  // Letters without a vowel, such as "HTML", are named one by one.
  if (/^[a-zł]{2,}$/.test(letters) && !/[aeiouy]/.test(letters))
    letters = letters.replace(/./g, "$&e");
  const sounds: Sound[] = [];
  for (let at = 0; at < letters.length; at++) {
    const pair = LETTER_PAIRS[letters.slice(at, at + 2)];
    const letter = letters[at]!;
    if (pair) {
      sounds.push(pair);
      at++;
    } else if (/\p{N}/u.test(letter))
      sounds.push(...Array.from({ length: DIGIT_SOUNDS }, () => "unknown" as const));
    else sounds.push(LETTERS[letter] ?? "unknown");
  }
  return sounds;
}

// Frames this far under the voice are silent, and what noise they hold says nothing.
const SILENT_LEVEL = -50;
/** Kept from ruling a sound out, since a frame can hold a click, an echo, or two sounds. */
const LEAST_FRAME_SCORE = -8;

/** How well each 10 ms frame of `pcm` matches each sound, summed from the start. */
function frameScores(pcm: Int16Array, rate: number) {
  const hop = Math.max(1, Math.round(rate * FRAME_SECONDS));
  const count = Math.floor(pcm.length / hop);
  const levels = new Float32Array(count);
  const octaves = new Float32Array(count);
  for (let frame = 0; frame < count; frame++) {
    // Twice as long as the step, so a low voice has a whole period in every frame.
    const start = Math.max(1, frame * hop - Math.floor(hop / 2));
    const end = Math.min(pcm.length, start + hop * 2);
    let energy = 0;
    let change = 0;
    for (let index = start; index < end; index++) {
      const sample = pcm[index]!;
      energy += sample * sample;
      change += (sample - pcm[index - 1]!) ** 2;
    }
    levels[frame] = 10 * Math.log10(energy / Math.max(1, end - start) + 1);
    octaves[frame] = Math.log2((rate / (2 * Math.PI)) * Math.sqrt(change / (energy || 1)) + 50);
  }
  const loud = [...levels].sort((a, b) => a - b)[Math.floor(count * 0.9)] ?? 0;
  if (loud === 0) return undefined;
  const totals = {} as Record<Sound, Float64Array>;
  for (const sound of Object.keys(SOUNDS) as Sound[]) {
    const { level, hertz } = SOUNDS[sound];
    const octave = Math.log2(hertz[0]);
    const base = -Math.log(level[1] * hertz[1]);
    const total = new Float64Array(count + 1);
    for (let frame = 0; frame < count; frame++) {
      const quiet = levels[frame]! - loud < SILENT_LEVEL;
      const louder = (Math.max(levels[frame]! - loud, SILENT_LEVEL - 5) - level[0]) / level[1];
      const higher = ((quiet ? 9.5 : octaves[frame]!) - octave) / hertz[1];
      total[frame + 1] =
        total[frame]! + Math.max(LEAST_FRAME_SCORE, base - (louder * louder + higher * higher) / 2);
    }
    totals[sound] = total;
  }
  const voiced = levels.reduce((sum, level) => sum + (level - loud > -32 ? 1 : 0), 0);
  return { count, totals, voiced };
}

/** What pausing after `word`, and not pausing, costs against how well the sound then fits. */
function pauseCosts(word: string) {
  if (/[.!?…:;。！？：；]["'”’»)\]]*$/u.test(word)) return { pause: 0, none: 4 };
  if (/[,–—，、-]["'”’»)\]]*$/u.test(word)) return { pause: 0.5, none: 1.5 };
  // Short words lean on the next one: "w", "do", "the", "a".
  return { pause: word.length === 1 ? 14 : word.length === 2 ? 7 : 5, none: 0 };
}

const PAUSE_MAX_FRAMES = 150;

/**
 * Lays the sounds that `words` spell over the audio, with pauses between words where they fit
 * best, and returns the frames of each word; `undefined` when the audio cannot hold them.
 */
function alignSounds(
  words: ReadonlyArray<string>,
  { count, totals, voiced }: NonNullable<ReturnType<typeof frameScores>>,
) {
  type State = { sound: Sound; word?: number; pause?: number; none?: number };
  const states: State[] = [{ sound: "silence" }];
  words.forEach((word, index) => {
    states.push(...wordSounds(word).map((sound) => ({ sound, word: index })));
    states.push({ sound: "silence", ...(index < words.length - 1 ? pauseCosts(word) : {}) });
  });
  const expected = states.reduce(
    (sum, state) => sum + (state.word === undefined ? 0 : SOUNDS[state.sound].length[0]),
    0,
  );
  const pace = Math.max(0.4, Math.min(2.5, voiced / (expected || 1)));
  // The best score of ending the states so far at each frame, and how long the last one took.
  let best = new Float64Array(count + 1).fill(-Infinity);
  best[0] = 0;
  const taken: Int16Array[] = [];
  for (const { sound, word, pause = 0, none = 0 } of states) {
    const silent = word === undefined;
    const total = totals[sound];
    const [length, spread] = SOUNDS[sound].length;
    const usual = length * pace;
    const least = silent ? 3 : Math.max(1, Math.floor(usual / 4));
    const most = Math.min(count, silent ? PAUSE_MAX_FRAMES : Math.ceil(usual * 3.2) + 2);
    const costs = new Float64Array(most + 1);
    for (let frames = least; frames <= most; frames++)
      costs[frames] = silent
        ? pause
        : (Math.log(frames / usual) / spread) ** 2 / 2 + Math.log(spread);
    const next = new Float64Array(count + 1);
    const lengths = new Int16Array(count + 1);
    for (let end = 0; end <= count; end++) {
      let score = silent ? best[end]! - none : -Infinity;
      for (let frames = least; frames <= most && frames <= end; frames++) {
        const start = end - frames;
        const candidate = best[start]! + total[end]! - total[start]! - costs[frames]!;
        if (candidate > score) {
          score = candidate;
          lengths[end] = frames;
        }
      }
      next[end] = score;
    }
    best = next;
    taken.push(lengths);
  }
  if (best[count] === -Infinity) return undefined;
  const spans = words.map(() => ({ start: count, end: 0 }));
  let end = count;
  for (let index = states.length - 1; index >= 0; index--) {
    const start = end - taken[index]![end]!;
    const span = spans[states[index]!.word ?? -1];
    if (span) {
      span.start = Math.min(span.start, start);
      span.end = Math.max(span.end, end);
    }
    end = start;
  }
  // A word without a sound is over as soon as it is reached.
  spans.forEach((span, index) => {
    if (span.end < span.start) span.start = span.end = spans[index - 1]?.end ?? 0;
  });
  return spans;
}

/**
 * Times `words` from the sound of the one line `pcm` speaks, by laying the kinds of sounds their
 * letters spell over it. Takes milliseconds, where an alignment model takes about as long as
 * making the speech did, and lands within a few hundredths of a second of one.
 */
export function timeWordsBySound(
  text: string,
  words: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  pcm: Int16Array,
  rate: number,
  startSeconds: number,
): SpeechSynthesisWord[] {
  const scores = frameScores(pcm, rate);
  const spans =
    scores &&
    alignSounds(
      words.map(({ start, end }) => text.slice(start, end)),
      scores,
    );
  if (!spans) return estimateWords(text, words, startSeconds, startSeconds + pcm.length / rate);
  return words.map((word, index) => ({
    ...word,
    startSeconds: startSeconds + spans[index]!.start * FRAME_SECONDS,
    endSeconds: startSeconds + spans[index]!.end * FRAME_SECONDS,
  }));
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

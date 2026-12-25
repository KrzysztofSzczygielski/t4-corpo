import { expect, it } from "vite-plus/test";
import { createSpeechTranscript, createSpeechUtterances } from "./utterances.ts";

const frame = 512;
const frameMs = frame / 16;
const leadMs = 300;

/** Feeds frames of `1` (voice) and `0` (quiet), each holding its number, `|` marking a move. */
function hear(sound: string) {
  const utterances = createSpeechUtterances({ frameSamples: frame, leadMs });
  const events: ReturnType<typeof utterances.add> = [];
  let at = 0;
  for (const mark of sound) {
    if (mark === "|") utterances.move();
    else events.push(...utterances.add(new Float32Array(frame).fill(++at), [Number(mark)]));
  }
  events.push(...utterances.flush());
  return events;
}
const framesOf = (pcm: Float32Array) => [pcm[0], pcm.at(-1)];
const quiet = (ms: number) => "0".repeat(Math.ceil(ms / frameMs));
const voice = (ms: number) => "1".repeat(Math.ceil(ms / frameMs));
const kinds = (sound: string) =>
  hear(sound)
    .map((event) => event.kind)
    .filter((kind) => kind !== "live");

it("hands on speech while it is said and once more, whole, when a pause ends it", () => {
  const events = hear(quiet(640) + voice(640) + quiet(960));
  // The live audio reaches back before the first sound, and nothing in it is given twice.
  const live = events.flatMap((event) => (event.kind === "live" ? [...event.pcm] : []));
  const heard = [...new Set(live)];
  expect(live.length).toBe(heard.length * frame);
  expect(heard).toEqual(Array.from(heard, (_, index) => heard[0]! + index));
  expect(heard[0]).toBeLessThan(21);
  // The utterance is frames 21 to 40, after 300 ms of silence and before 250 ms of it.
  const [utterance, ...rest] = events.filter((event) => event.kind === "utterance");
  expect(framesOf(utterance!.pcm)).toEqual([11, 48]);
  expect(rest).toEqual([]);
});

it("keeps a short pause inside an utterance and ignores a click", () => {
  expect(kinds(quiet(640) + voice(320) + quiet(320) + voice(320) + quiet(640))).toEqual([
    "utterance",
  ]);
  expect(kinds(quiet(640) + voice(32) + quiet(640))).toEqual([]);
});

it("ends an utterance cut off by the end of the recording, however short", () => {
  expect(kinds(quiet(640) + voice(320))).toEqual(["utterance"]);
  expect(kinds(quiet(640) + voice(32))).toEqual(["utterance"]);
  const isCut = (sound: string) =>
    hear(sound).flatMap((event) => (event.kind === "utterance" ? [event.cut] : []));
  expect(isCut(quiet(640) + voice(320) + quiet(128))).toEqual([true]);
  expect(isCut(quiet(640) + voice(320) + quiet(320))).toEqual([false]);
  expect(isCut(voice(640) + "|" + voice(96) + quiet(64) + voice(640) + quiet(640))).toEqual([
    true,
    false,
  ]);
});

it("reports a move between two utterances", () => {
  expect(kinds(voice(640) + quiet(640) + "|" + quiet(320) + voice(640) + quiet(640))).toEqual([
    "utterance",
    "moved",
    "utterance",
  ]);
  expect(kinds("|" + quiet(320) + "||")).toEqual(["moved", "moved", "moved"]);
});

it("hears the word out that a move interrupts, and gives one begun with the move to it", () => {
  const interrupted = hear(quiet(640) + voice(640) + "|" + voice(96) + quiet(64) + voice(640));
  const [first, second] = interrupted.filter((event) => event.kind === "utterance");
  expect(interrupted.map((event) => event.kind).filter((kind) => kind !== "live")).toEqual([
    "utterance",
    "moved",
    "utterance",
  ]);
  // The word sounds until frame 43. The next utterance starts after it, not with its end.
  expect(framesOf(first!.pcm)).toEqual([11, 44]);
  expect(second!.pcm[0]).toBe(44);
  expect(kinds(quiet(640) + voice(128) + "|" + voice(640))).toEqual(["moved", "utterance"]);
});

// A model that reads words from the audio itself: every word is a stretch of one value.
const VOCABULARY = [
  "",
  "wyślij",
  "raport",
  "do",
  "domku",
  "jutro",
  "Tomasza",
  "zadzwoń",
  "i",
  "dzisiaj",
];
const WORD_MS = 400;
const LAG_MS = 250;
/** `said` after `leadMs` of silence, its words 100 ms apart and `/` a pause of half a second. */
function speak(said: string, lead = leadMs) {
  const samples: number[] = new Array(lead * 16).fill(0);
  for (const word of said.split(" ")) {
    if (word === "/") samples.push(...new Array(500 * 16).fill(0));
    else samples.push(...new Array(WORD_MS * 16).fill(VOCABULARY.indexOf(word)));
    samples.push(...new Array(100 * 16).fill(0));
  }
  return Float32Array.from([...samples, ...new Array(150 * 16).fill(0)]);
}
/** Writes a capital after a pause, unless the word before it is one a sentence cannot end with. */
function recognize(pcm: Float32Array) {
  const found: { value: number; from: number; to: number }[] = [];
  for (let at = 0; at < pcm.length; at++) {
    const value = pcm[at]!;
    const last = found.at(-1);
    if (value === 0) continue;
    if (last && last.value === value && last.to === at) last.to++;
    else found.push({ value, from: at, to: at + 1 });
  }
  const words = found.filter(({ from, to }) => to - from > 100 * 16);
  const ends = words.map(({ value, to }, index) => {
    const next = words[index + 1];
    if (!next) return true;
    return next.from - to > 400 * 16 && VOCABULARY[next.value] !== "i" && value !== 3;
  });
  return words.map(({ value, from }, index) => {
    const word = VOCABULARY[value]!;
    const starts = index === 0 || ends[index - 1];
    return {
      text: `${starts ? word[0]!.toUpperCase() + word.slice(1) : word}${ends[index] ? "." : ""}`,
      t0Ms: from / 16 + LAG_MS,
    };
  });
}
function transcribe(longestMs = 8_000) {
  const heard: string[] = [];
  const transcript = createSpeechTranscript(
    async (pcm) => {
      const words = recognize(pcm);
      heard.push(words.map((word) => word.text).join(" "));
      return words;
    },
    { leadMs, longestMs },
  );
  return { transcript, heard };
}

it("tells a pause inside a sentence from one between two", async () => {
  const { transcript, heard } = transcribe();
  await transcript.add(speak("wyślij raport"), "");
  expect(transcript.passage()).toEqual({ text: "Wyślij raport." });
  await transcript.add(speak("i zadzwoń"), "");
  expect(transcript.passage()).toEqual({ text: "Wyślij raport i zadzwoń." });
  await transcript.add(speak("wyślij raport do domku"), "");
  expect(transcript.next()).toEqual({ text: "Wyślij raport i zadzwoń. Wyślij raport do domku." });
  expect(heard).toEqual([
    "Wyślij raport.",
    "Wyślij raport i zadzwoń.",
    "Wyślij raport i zadzwoń. Wyślij raport do domku.",
  ]);
  expect(transcript.passage()).toEqual({ text: "" });
});

it("hears words said into a sentence after the words in front of them, without the wrong one", async () => {
  const { transcript, heard } = transcribe();
  await transcript.add(speak("wyślij raport do domku jutro"), "");
  transcript.next("Wyślij raport do ");
  await transcript.add(speak("Tomasza"), "");
  expect(transcript.next("Wyślij raport do Tomasza ")).toEqual({
    text: "Tomasza.",
    startsWithName: true,
  });
  await transcript.add(speak("dzisiaj"), "");
  expect(transcript.next()).toEqual({ text: "dzisiaj.", startsWithName: false });
  expect(heard.slice(1)).toEqual(["Wyślij raport do Tomasza.", "Tomasza dzisiaj."]);
});

it("hears words after another sentence when the ones in front of them were not said", async () => {
  const { transcript, heard } = transcribe();
  transcript.next("Napisz ");
  await transcript.add(speak("zadzwoń"), "");
  // Nothing was said before, so how the word is written inside a sentence stays open.
  expect(transcript.next("Napisz ")).toEqual({ text: "Zadzwoń." });
  await transcript.add(speak("dzisiaj"), "");
  expect(transcript.next()).toEqual({ text: "dzisiaj.", startsWithName: false });
  expect(heard).toEqual(["Zadzwoń.", "Zadzwoń dzisiaj."]);
});

it("falls back on the utterance alone and then on the live text", async () => {
  const answers = [["Wyślij"], ["Wyślij"], ["Raport", "jutro."], [], []];
  const transcript = createSpeechTranscript(
    async () => answers.shift()!.map((text, index) => ({ text, t0Ms: 600 + index * 400 })),
    { leadMs, longestMs: 8_000 },
  );
  await transcript.add(speak("wyślij"), "wyślij");
  // Too little came back in the context, so the utterance is heard by itself.
  await transcript.add(speak("raport jutro"), "raport jutro");
  expect(transcript.passage().text).toBe("Wyślij. Raport jutro.");
  await transcript.add(speak("dzisiaj"), "dzisiaj");
  expect(transcript.passage().text).toBe("Wyślij. Raport jutro. dzisiaj");
});

it("drops words that come after the speech a recording was stopped in", async () => {
  const heardMs: number[] = [];
  const transcript = createSpeechTranscript(
    async (pcm) => {
      heardMs.push(pcm.length / 16);
      return [
        { text: "Zadzwoń", t0Ms: 550 },
        { text: "do", t0Ms: 1_190 },
        { text: "mnie.", t0Ms: 1_350 },
      ];
    },
    { leadMs, longestMs: 8_000 },
  );
  const spoken = new Float32Array(1_000 * 16);
  await transcript.add(spoken, "zadzwoń do", true);
  expect(transcript.next()).toEqual({ text: "Zadzwoń do" });
  await transcript.add(spoken, "zadzwoń do");
  expect(transcript.next()).toEqual({ text: "Zadzwoń do mnie." });
  expect(heardMs).toEqual([1_640, 1_000]);
});

it("keeps the live text of a long utterance and hears only how it starts", async () => {
  const { transcript, heard } = transcribe(4_000);
  await transcript.add(speak("wyślij raport"), "");
  const long = speak("i zadzwoń do domku jutro i wyślij raport do domku");
  expect(transcript.isLong(long)).toBe(true);
  await transcript.add(long, "I zadzwoń do domku jutro i wyślij raport do domku.");
  expect(transcript.passage().text).toBe(
    "Wyślij raport i zadzwoń do domku jutro i wyślij raport do domku.",
  );
  expect(heard.at(-1)!.split(" ").length).toBeLessThan(9);
});

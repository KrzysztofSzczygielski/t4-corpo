import { describe, expect, it } from "vite-plus/test";

import { estimateWords, textWords, timeWordsBySound } from "./wordAlignment.ts";

describe("estimateWords", () => {
  it("spreads words over the span with longer pauses after punctuation", () => {
    const text = "One two. Three";
    const words = estimateWords(text, textWords(text), 1, 3);
    expect(words.map((word) => text.slice(word.start, word.end))).toEqual(["One", "two.", "Three"]);
    expect(words[0]!.startSeconds).toBe(1);
    expect(words.at(-1)!.endSeconds).toBe(3);
    // "two." carries a sentence pause, so it lasts longer than "One".
    expect(words[1]!.endSeconds - words[1]!.startSeconds).toBeGreaterThan(
      words[0]!.endSeconds - words[0]!.startSeconds,
    );
  });
});

describe("timeWordsBySound", () => {
  const rate = 16_000;
  const tone = (seconds: number) =>
    Int16Array.from({ length: seconds * rate }, (_, index) => 8_000 * Math.sin(index / 3));
  const quiet = (seconds: number) => new Int16Array(seconds * rate);
  const joined = (...parts: Int16Array[]) => Int16Array.from(parts.flatMap((part) => [...part]));

  it("starts words where speech starts and leaves the pause between them", () => {
    const text = "tama, tama";
    const pcm = joined(quiet(0.5), tone(1), quiet(0.5), tone(1), quiet(0.5));
    const [first, second] = timeWordsBySound(text, textWords(text), pcm, rate, 10);
    expect(first!.startSeconds).toBeCloseTo(10.5, 1);
    expect(first!.endSeconds).toBeCloseTo(11.5, 1);
    expect(second!.startSeconds).toBeCloseTo(12, 1);
    expect(second!.endSeconds).toBeCloseTo(13, 1);
  });

  it("spreads the words over silence", () => {
    const words = timeWordsBySound("a b", textWords("a b"), quiet(1), rate, 2);
    expect(words[0]!.startSeconds).toBe(2);
    expect(words.at(-1)!.endSeconds).toBe(3);
  });
});

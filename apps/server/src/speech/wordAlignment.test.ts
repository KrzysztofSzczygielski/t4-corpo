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
  // Pseudorandom, so it is as bright as an "s" and the same in every run.
  const hiss = (seconds: number) => {
    let state = 7;
    return Int16Array.from({ length: seconds * rate }, () => {
      state = (state * 16_807) % 2_147_483_647;
      return (state / 2_147_483_647 - 0.5) * 6_000;
    });
  };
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

  it("finds a word by the sounds it spells, however long they take", () => {
    const text = "aaaa sssa";
    const pcm = joined(tone(1), hiss(0.4), tone(0.1));
    const [first, second] = timeWordsBySound(text, textWords(text), pcm, rate, 0);
    expect(first!.endSeconds).toBeCloseTo(1, 1);
    expect(second!.startSeconds).toBeCloseTo(1, 1);
  });

  it("puts a pause before a one-letter word rather than after it", () => {
    const text = "ala i ala";
    const pcm = joined(tone(0.4), quiet(0.3), tone(0.6));
    const [first, second, third] = timeWordsBySound(text, textWords(text), pcm, rate, 0);
    expect(first!.endSeconds).toBeCloseTo(0.4, 1);
    expect(second!.startSeconds).toBeCloseTo(0.7, 1);
    expect(third!.startSeconds).toBeGreaterThan(second!.startSeconds);
  });

  it("gives a symbol between words no time", () => {
    const text = "tama – tama";
    const pcm = joined(tone(0.5), quiet(0.3), tone(0.5));
    const [first, dash, last] = timeWordsBySound(text, textWords(text), pcm, rate, 0);
    expect(dash!.startSeconds).toBe(first!.endSeconds);
    expect(dash!.endSeconds).toBe(dash!.startSeconds);
    expect(last!.startSeconds).toBeCloseTo(0.8, 1);
  });

  it("spreads the words over silence", () => {
    const words = timeWordsBySound("a b", textWords("a b"), quiet(1), rate, 2);
    expect(words[0]!.startSeconds).toBe(2);
    expect(words.at(-1)!.endSeconds).toBe(3);
  });
});

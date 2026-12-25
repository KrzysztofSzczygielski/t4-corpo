/**
 * Speech recognition starts every utterance with a capital. Words that go on with a sentence lose
 * it, unless they start with a name, an abbreviation or the English "I".
 */
export function continueSentence(
  text: string,
  startsWithName: boolean | undefined,
  language: string | undefined,
): string {
  const [word = ""] = /^[\p{L}\p{M}\p{N}]+/u.exec(text) ?? [];
  if (!/^\p{Lu}[\p{Ll}\p{M}]*$/u.test(word) || startsWithName) return text;
  const base = language?.split(/[-_]/, 1)[0]?.toLowerCase();
  // German nouns have a capital too, so there an unknown word is left as it was heard.
  if (startsWithName === undefined && (base === "de" || word === "I")) return text;
  return text.charAt(0).toLocaleLowerCase(base) + text.slice(1);
}

/**
 * Some sentences are heard without the capital they start with. A word with its own spelling, like
 * iPhone or mp3, keeps it, and Georgian has no such capitals.
 */
export function startSentence(text: string, language: string | undefined): string {
  return text.replace(
    /^([\s¿¡]*)((?!\p{Script=Georgian})\p{Ll})(?=[\p{Ll}\p{M}]*(?![\p{L}\p{M}\p{N}]))/u,
    (_, before: string, letter: string) =>
      before + letter.toLocaleUpperCase(language?.split(/[-_]/, 1)[0]?.toLowerCase()),
  );
}

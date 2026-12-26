/**
 * T4: spell checking that stays on this computer. Windows checks Polish with its own dictionary,
 * and the bundled en-US one keeps English words from being underlined.
 */
// oxlint-disable effecttsgo/node-builtin-import -- the dictionary must be in place before the session reads its languages, in the same task
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Session } from "electron";

export const POLISH = "pl";
const ENGLISH = "en-US";
/** The name Chromium looks for in a profile before it tries to download the dictionary. */
export const ENGLISH_DICTIONARY_FILE = "en-US-10-1.bdic";

/** Chromium refuses to connect to port 1, so a missing dictionary is never fetched from Google. */
const NO_DOWNLOADS_URL = "http://127.0.0.1:1/";

function installEnglishDictionary(sources: ReadonlyArray<string>, profileDir: string): boolean {
  const target = NodePath.join(profileDir, "Dictionaries", ENGLISH_DICTIONARY_FILE);
  try {
    if (NodeFS.existsSync(target)) return true;
    const source = sources.find((candidate) => NodeFS.existsSync(candidate));
    if (source === undefined) return false;
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    // Written, not copied: the source may be inside the app archive.
    NodeFS.writeFileSync(target, NodeFS.readFileSync(source));
    return true;
  } catch {
    return false;
  }
}

/** Other systems would have to download Polish, so the checker stays off there. */
export function configureSpellChecking(
  session: Session,
  input: {
    readonly platform: NodeJS.Platform;
    readonly englishDictionarySources: ReadonlyArray<string>;
  },
): void {
  if (input.platform !== "win32") {
    session.setSpellCheckerEnabled(false);
    return;
  }
  session.setSpellCheckerDictionaryDownloadURL(NO_DOWNLOADS_URL);
  const hasEnglish =
    session.storagePath !== null &&
    installEnglishDictionary(input.englishDictionarySources, session.storagePath);
  session.setSpellCheckerLanguages(hasEnglish ? [POLISH, ENGLISH] : [POLISH]);
  session.setSpellCheckerEnabled(true);
}

/** Polish corrections first; Chromium's own list is English only once both languages are on. */
export function mergeSuggestions(
  polish: ReadonlyArray<string>,
  chromium: ReadonlyArray<string>,
): string[] {
  const english = chromium.filter((word) => !polish.includes(word));
  return [...polish.slice(0, english.length > 0 ? 3 : 6), ...english].slice(0, 6);
}

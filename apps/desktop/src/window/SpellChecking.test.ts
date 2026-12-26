// oxlint-disable effecttsgo/node-builtin-import -- exercises the synchronous dictionary install on real files
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { Session } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  configureSpellChecking,
  ENGLISH_DICTIONARY_FILE,
  mergeSuggestions,
} from "./SpellChecking.ts";

let root: string;
beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-spelling-"));
});
afterEach(() => {
  NodeFS.rmSync(root, { recursive: true, force: true });
});

const makeSession = () => ({
  storagePath: NodePath.join(root, "profile"),
  setSpellCheckerEnabled: vi.fn(),
  setSpellCheckerLanguages: vi.fn(),
  setSpellCheckerDictionaryDownloadURL: vi.fn(),
});
const configure = (
  session: ReturnType<typeof makeSession>,
  platform: NodeJS.Platform,
  source: string,
) =>
  configureSpellChecking(session as unknown as Session, {
    platform,
    englishDictionarySources: [NodePath.join(root, "missing"), source],
  });

describe("configureSpellChecking", () => {
  it("installs English before enabling it and never downloads from another host", () => {
    const source = NodePath.join(root, "bundled");
    NodeFS.writeFileSync(source, "dictionary");
    const session = makeSession();
    const installed = NodePath.join(session.storagePath, "Dictionaries", ENGLISH_DICTIONARY_FILE);
    session.setSpellCheckerLanguages.mockImplementation(() => {
      expect(NodeFS.readFileSync(installed, "utf8")).toBe("dictionary");
      const url = session.setSpellCheckerDictionaryDownloadURL.mock.calls[0]?.[0] as string;
      expect(new URL(url).hostname).toBe("127.0.0.1");
    });
    configure(session, "win32", source);
    expect(session.setSpellCheckerLanguages).toHaveBeenCalledWith(["pl", "en-US"]);
    expect(session.setSpellCheckerEnabled).toHaveBeenCalledWith(true);
  });

  it("checks Polish alone when the English dictionary is missing", () => {
    const session = makeSession();
    configure(session, "win32", NodePath.join(root, "also-missing"));
    expect(session.setSpellCheckerLanguages).toHaveBeenCalledWith(["pl"]);
  });

  it("stays off where Polish would have to be downloaded", () => {
    const session = makeSession();
    configure(session, "linux", NodePath.join(root, "bundled"));
    expect(session.setSpellCheckerEnabled).toHaveBeenCalledExactlyOnceWith(false);
    expect(session.setSpellCheckerLanguages).not.toHaveBeenCalled();
  });
});

describe("mergeSuggestions", () => {
  it("puts Polish first and leaves room for English", () => {
    expect(mergeSuggestions(["a", "b", "c", "d"], ["a", "x", "y", "z"])).toEqual([
      "a",
      "b",
      "c",
      "x",
      "y",
      "z",
    ]);
    expect(mergeSuggestions(["a", "b", "c", "d"], [])).toEqual(["a", "b", "c", "d"]);
    expect(mergeSuggestions([], ["which"])).toEqual(["which"]);
  });
});

/**
 * T4: corrections from the Windows spell checker (ISpellChecker). Chromium uses the same checker to
 * find misspelled Polish words, but drops its corrections when a second language is enabled.
 */
const CLSCTX_INPROC_SERVER = 1;
const COINIT_APARTMENTTHREADED = 2;
// Positions in the COM method tables declared in spellcheck.h and objidl.h.
const RELEASE = 2;
const FACTORY_CREATE_SPELL_CHECKER = 5;
const CHECKER_SUGGEST = 5;
const ENUM_STRING_NEXT = 3;

/** A GUID in memory: the first three groups are little-endian. */
function guid(text: string): Buffer {
  const bytes = Buffer.from(text.replaceAll("-", ""), "hex");
  bytes.subarray(0, 4).reverse();
  bytes.subarray(4, 6).reverse();
  bytes.subarray(6, 8).reverse();
  return bytes;
}

const SPELL_CHECKER_FACTORY_CLASS = guid("7AB36653-1796-484B-BDFA-E74F1DB7C1DC");
const SPELL_CHECKER_FACTORY = guid("8E018A9D-2415-4677-BF08-794EA61F94BB");

export type SuggestSpelling = (word: string) => string[];

/** Runs on the calling thread. Throws when Windows has no spell checker for the language. */
export async function openWindowsSpellSuggestions(
  loadKoffi: () => Promise<typeof import("koffi")>,
  language: string,
): Promise<SuggestSpelling> {
  const koffi = await loadKoffi();
  const ole32 = koffi.load("ole32.dll");
  const coInitializeEx = ole32.func("__stdcall", "CoInitializeEx", "int32", ["void *", "uint32"]);
  const coCreateInstance = ole32.func("__stdcall", "CoCreateInstance", "int32", [
    "void *",
    "void *",
    "uint32",
    "void *",
    koffi.out(koffi.pointer("void *")),
  ]);
  const coTaskMemFree = ole32.func("__stdcall", "CoTaskMemFree", "void", ["void *"]);
  const outPointer = koffi.out(koffi.pointer("void *"));
  const fromString = koffi.proto("__stdcall", null, "int32", ["void *", "str16", outPointer]);
  const next = koffi.proto("__stdcall", null, "int32", ["void *", "uint32", outPointer, "void *"]);
  const release = koffi.proto("__stdcall", null, "uint32", ["void *"]);

  const method = (object: unknown, index: number, prototype: typeof fromString) =>
    koffi.decode(koffi.decode(koffi.decode(object, "void *"), index * 8, "void *"), prototype) as (
      ...args: ReadonlyArray<unknown>
    ) => number;
  const check = (status: number, operation: string) => {
    if (status < 0) throw new Error(`${operation} failed with status ${status}`);
  };

  // Electron's main thread already has COM; the call then only reports that.
  coInitializeEx(null, COINIT_APARTMENTTHREADED);
  const out: [unknown] = [null];
  check(
    coCreateInstance(
      SPELL_CHECKER_FACTORY_CLASS,
      null,
      CLSCTX_INPROC_SERVER,
      SPELL_CHECKER_FACTORY,
      out,
    ),
    "CoCreateInstance",
  );
  const factory = out[0];
  const created = method(factory, FACTORY_CREATE_SPELL_CHECKER, fromString)(factory, language, out);
  method(factory, RELEASE, release)(factory);
  check(created, "CreateSpellChecker");
  const checker = out[0];

  return (word) => {
    const list: [unknown] = [null];
    check(method(checker, CHECKER_SUGGEST, fromString)(checker, word, list), "Suggest");
    const suggestions: string[] = [];
    const item: [unknown] = [null];
    // S_OK is 0; the end of the list is S_FALSE.
    while (method(list[0], ENUM_STRING_NEXT, next)(list[0], 1, item, null) === 0) {
      suggestions.push(koffi.decode(item[0], "char16_t", -1) as string);
      coTaskMemFree(item[0]);
    }
    method(list[0], RELEASE, release)(list[0]);
    return suggestions;
  };
}

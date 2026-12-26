import { expect, it } from "vite-plus/test";

import { openWindowsSpellSuggestions } from "./WindowsSpellSuggestions.ts";

const open = (language: string) => openWindowsSpellSuggestions(() => import("koffi"), language);
// A plain rejection means Windows lacks the language; anything else is a bug and must fail here.
const suggest = await open("pl-PL").catch((error: unknown) => {
  if (error instanceof TypeError) throw error;
  return undefined;
});

// Only a Windows with the Polish spell checker can run these.
it.skipIf(suggest === undefined)("reads Polish corrections from Windows", () => {
  expect(suggest?.("ktury")).toContain("który");
  expect(suggest?.("wiadomosc")).toContain("wiadomość");
});

it.skipIf(suggest === undefined)("rejects a language Windows does not have", async () => {
  await expect(open("xx-XX")).rejects.toThrow();
});

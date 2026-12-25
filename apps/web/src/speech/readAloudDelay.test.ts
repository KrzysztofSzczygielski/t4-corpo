import { afterEach, expect, it, vi } from "vite-plus/test";
import { automaticHighlightDelay, detectHighlightDelay } from "./readAloudDelay";

afterEach(() => vi.unstubAllGlobals());

const outputs = (...labels: string[]) =>
  vi.stubGlobal("navigator", {
    mediaDevices: {
      enumerateDevices: async () => [
        { kind: "audioinput", deviceId: "default", label: "Default - Remote Audio" },
        ...labels.map((label, index) => ({
          kind: "audiooutput",
          deviceId: index ? String(index) : "default",
          label,
        })),
      ],
    },
  });

it("waits for the sound of a Remote Desktop session, whatever Windows calls it", async () => {
  for (const label of ["Audio zdalne", "Default - Remote Audio", "Domyślne - Audio zdalne"]) {
    outputs(label, "Speakers (Realtek)");
    await detectHighlightDelay();
    expect(automaticHighlightDelay()).toBeGreaterThan(0);
  }
});

it("does not wait for an output that plays at once, or one the browser will not name", async () => {
  outputs("Default - Speakers (Realtek)", "Remote Audio");
  await detectHighlightDelay();
  expect(automaticHighlightDelay()).toBe(0);
  outputs("");
  await detectHighlightDelay();
  expect(automaticHighlightDelay()).toBe(0);
  vi.stubGlobal("navigator", {});
  await detectHighlightDelay();
  expect(automaticHighlightDelay()).toBe(0);
});

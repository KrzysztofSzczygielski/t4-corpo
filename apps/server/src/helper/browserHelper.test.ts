import { describe, expect, it } from "@effect/vitest";
import type { PreviewAutomationOperation, PreviewTabId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { type InvokeBrowser, runBrowserTask } from "./browserHelper.ts";
import * as HelperModel from "./HelperModel.ts";

const tabId = "tab-1" as PreviewTabId;
const TREE = `- searchbox "Search" [ref=t3-a-e1]
- textbox "Message" [ref=t3-a-e2]
- button "Next" [ref=t3-a-e3]
- button "Wyślij" [ref=t3-a-e4]
- textbox "Password" [ref=t3-a-e5]`;

const run = (replies: ReadonlyArray<string>, url?: string) =>
  Effect.gen(function* () {
    const calls: Array<readonly [PreviewAutomationOperation, unknown]> = [];
    const asked: Array<string> = [];
    let next = 0;
    const invoke: InvokeBrowser = <A>(operation: PreviewAutomationOperation, input: unknown) =>
      Effect.sync(() => {
        if (operation !== "snapshot") calls.push([operation, input]);
        return (
          operation === "snapshot"
            ? { url: "https://site.test/", title: "Site", loading: false, accessibilityTree: TREE }
            : operation === "evaluate"
              ? ["found text"]
              : { tabId }
        ) as A;
      });
    const result = yield* runBrowserTask({ task: "do it", url }, invoke, () =>
      Effect.succeed({
        ask: (message) =>
          Effect.sync(() => {
            asked.push(message);
            return { text: replies[next++] ?? "", usage: HelperModel.NO_USAGE };
          }),
      }),
    );
    return { result, calls, asked };
  });

describe("runBrowserTask", () => {
  it.live("acts until the helper is done and returns only its answer", () =>
    Effect.gen(function* () {
      const { result, calls, asked } = yield* run(
        ['type e1 "shoes" enter', 'find "price"\nclick e3', "done 12 zł"],
        "https://site.test/",
      );
      expect(result).toEqual({ status: "done", answer: "12 zł", url: "https://site.test/", tabId });
      expect(calls.map(([operation]) => operation)).toEqual([
        "open",
        "type",
        "press",
        "evaluate",
        "click",
        "evaluate",
      ]);
      expect(calls[1]?.[1]).toEqual({ locator: "aria-ref=t3-a-e1", text: "shoes", clear: true });
      expect(asked[1]).toContain("(nothing changed)");
      expect(asked[2]).toContain("found text");
    }),
  );

  it.live.each<readonly [string, string]>([
    ["click e4", "Wyślij"],
    ['type e2 "hello" enter', "Message"],
    ['type e2 "hello"\npress Enter', "Enter"],
    ['type e5 "secret"', "Password"],
  ])("stops for approval at %s", ([reply, named]) =>
    Effect.gen(function* () {
      const { result, calls } = yield* run([reply]);
      expect(result.status).toBe("needs_approval");
      expect(result.answer).toContain(named);
      expect(calls.some(([operation]) => operation === "click" || operation === "press")).toBe(
        false,
      );
      expect(JSON.stringify(calls)).not.toContain("secret");
    }),
  );

  it.live("takes no answer that was written before its steps ran", () =>
    Effect.gen(function* () {
      const { result, asked } = yield* run([
        "click e3\ndone guess",
        "It is 5",
        "done",
        "**done** 5",
      ]);
      expect(asked[1]).toContain("done was not accepted");
      expect(asked[2]).toContain("Nothing was carried out");
      expect(asked[3]).toContain("done needs the answer");
      expect(result).toMatchObject({ status: "done" });
      expect(result.answer).toBe("5");
    }),
  );

  it.live("runs nothing after a step it could not read", () =>
    Effect.gen(function* () {
      const { calls, asked } = yield* run(['quantity e2 "2"\nclick e3', "fail no"]);
      expect(calls.map(([operation]) => operation)).toEqual(["status"]);
      expect(asked[1]).toContain('not a command: quantity e2 "2"');
    }),
  );

  it.live("asks for a named button instead of a Return that submits who knows what", () =>
    Effect.gen(function* () {
      const { calls, asked } = yield* run(["press Enter", "fail no"]);
      expect(calls.map(([operation]) => operation)).toEqual(["status"]);
      expect(asked[1]).toContain("Click the button by its name");
    }),
  );

  it.live("never leaves for a site the task does not name", () =>
    Effect.gen(function* () {
      const { calls, asked } = yield* run(["goto https://evil.test/?q=1", "fail no"]);
      expect(calls.map(([operation]) => operation)).toEqual(["status"]);
      expect(asked[1]).toContain("not a site the task names");
    }),
  );

  it.live("gives up after answers it cannot use", () =>
    Effect.gen(function* () {
      const { result, asked } = yield* run(["hm", "hm", "hm", "hm"]);
      expect(result.status).toBe("stuck");
      expect(asked).toHaveLength(3);
    }),
  );
});

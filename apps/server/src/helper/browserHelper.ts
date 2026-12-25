import {
  OrchestratorMcpFailure,
  type PreviewAutomationError,
  type PreviewAutomationOperation,
  type PreviewAutomationSnapshot,
  type PreviewAutomationStatus,
  type PreviewTabId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import {
  BROWSER_HELPER_PROMPT,
  type BrowserCommand,
  describeView,
  evidenceFor,
  hasConsequence,
  isPasswordField,
  isSearchField,
  mayVisit,
  type PageElement,
  type PageView,
  pageView,
  parseCommands,
} from "./browserLanguage.ts";
import * as HelperModel from "./HelperModel.ts";

const MAX_TURNS = 20;
const MAX_MS = 180_000;
const MAX_FAILURES = 3;
const SETTLE_MS = 350;
const SCROLL_PIXELS = 700;
const FIND_RADIUS = 220;
const FIND_MATCHES = 5;

export interface BrowserTaskResult {
  readonly status: "done" | "needs_approval" | "stuck";
  readonly answer: string;
  readonly pageText?: string;
  readonly url: string;
  readonly tabId?: PreviewTabId;
}

/** One operation on the thread's tab, as the preview tools make it. */
export type InvokeBrowser = <A>(
  operation: PreviewAutomationOperation,
  input: unknown,
  tabId?: PreviewTabId,
) => Effect.Effect<A, PreviewAutomationError>;

/** What ends the work: the person has the tab, or there is none. Anything else the helper can try to work around. */
const isFinal = (error: PreviewAutomationError) =>
  /ControlInterrupted|Unavailable|TabNotFound|NoFocusedOwner|HostDisconnected|Unsupported/.test(
    error._tag,
  );

const findExpression = (words: string) =>
  `(() => { const text = document.body ? document.body.innerText : ""; const all = text.toLowerCase(); const words = ${JSON.stringify(words.toLowerCase())}; const found = []; let at = all.indexOf(words); while (at >= 0 && found.length < ${FIND_MATCHES}) { found.push(text.slice(Math.max(0, at - ${FIND_RADIUS}), at + words.length + ${FIND_RADIUS}).replace(/\\s+/g, " ")); at = all.indexOf(words, at + words.length + ${FIND_RADIUS}); } return found; })()`;

type Step =
  | { readonly end: Omit<BrowserTaskResult, "url" | "tabId"> }
  | { readonly note?: string; readonly stop?: boolean };

export const runBrowserTask = Effect.fn("runBrowserTask")(function* (
  input: {
    readonly task: string;
    readonly url?: string | undefined;
    readonly tabId?: PreviewTabId | undefined;
  },
  invoke: InvokeBrowser,
  openHelper: HelperModel.HelperModel["Service"]["open"],
) {
  const startedAt = yield* Clock.currentTimeMillis;
  let usage = HelperModel.NO_USAGE;
  let turns = 0;

  const opened =
    input.url === undefined
      ? yield* invoke<PreviewAutomationStatus>("status", {}, input.tabId)
      : yield* invoke<PreviewAutomationStatus>(
          "open",
          { url: input.url, reuseExistingTab: true },
          input.tabId,
        );
  const tabId = opened.tabId ?? input.tabId;
  if (tabId === undefined || tabId === null) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "No page is open. Pass `url`.",
    });
  }

  const readPage = Effect.gen(function* () {
    // A page that changes under the snapshot fails it once; the next one sees the new page.
    const read = invoke<PreviewAutomationSnapshot>("snapshot", { pixelsRequired: false }, tabId);
    let snapshot = yield* read.pipe(
      Effect.catchIf(
        (error) => !isFinal(error),
        () => Effect.sleep(SETTLE_MS).pipe(Effect.andThen(read)),
      ),
    );
    for (let wait = 0; snapshot.loading && wait < 6; wait++) {
      yield* Effect.sleep(SETTLE_MS * 2);
      snapshot = yield* read;
    }
    return pageView({
      url: snapshot.url,
      title: snapshot.title,
      tree: typeof snapshot.accessibilityTree === "string" ? snapshot.accessibilityTree : "",
    });
  });

  const perform = Effect.fn("runBrowserTask.perform")(function* (
    command: BrowserCommand,
    view: PageView,
    typed: { field?: PageElement },
  ): Effect.fn.Return<Step, PreviewAutomationError> {
    const target = "ref" in command ? view.elements.get(command.ref) : undefined;
    if ("ref" in command && target === undefined) {
      return { note: `${command.ref} is not on the page now`, stop: true };
    }
    const locator = `aria-ref=${target?.ref}`;
    const named = target ? `${target.role} "${target.label}"` : "";
    switch (command.kind) {
      case "done":
        return { end: { status: "done", answer: command.text } };
      case "fail":
        return { end: { status: "stuck", answer: command.text } };
      case "ask":
        return { end: { status: "needs_approval", answer: command.text } };
      case "look":
        return { stop: true };
      case "click": {
        const unnamedAfterTyping =
          target!.role === "button" &&
          target!.label === "" &&
          typed.field !== undefined &&
          !isSearchField(typed.field);
        if (hasConsequence(target!) || unnamedAfterTyping) {
          return { end: { status: "needs_approval", answer: `Left to do: click ${named}.` } };
        }
        yield* invoke("click", { locator }, tabId);
        // A link or button usually leads elsewhere; the rest of the reply was a guess about it.
        return target!.role === "link" ? { stop: true } : {};
      }
      case "hover":
        yield* invoke("hover", { locator }, tabId);
        return {};
      case "type":
        if (isPasswordField(target!)) {
          return {
            end: { status: "needs_approval", answer: `The user has to fill in ${named} themself.` },
          };
        }
        yield* invoke("type", { locator, text: command.text, clear: true }, tabId);
        typed.field = target!;
        if (!command.enter) return {};
        if (!isSearchField(target!)) {
          return { end: { status: "needs_approval", answer: `Left to do: submit ${named}.` } };
        }
        yield* invoke("press", { key: "Enter" }, tabId);
        return { stop: true };
      case "select":
        yield* invoke("select", { locator, values: [command.value] }, tabId);
        return {};
      case "press": {
        const submits = /^(?:enter|return|space| )$/i.test(command.key);
        if (submits && typed.field === undefined) {
          return {
            note: `${command.key} was not pressed: it is unclear what it would submit. Click the button by its name.`,
            stop: true,
          };
        }
        if (submits && !isSearchField(typed.field!)) {
          return { end: { status: "needs_approval", answer: `Left to do: press ${command.key}.` } };
        }
        yield* invoke("press", { key: command.key }, tabId);
        return {};
      }
      case "scroll":
        yield* invoke("scroll", { deltaY: command.down ? SCROLL_PIXELS : -SCROLL_PIXELS }, tabId);
        return { stop: true };
      case "goto":
        if (!mayVisit(command.url, view.url, input.task)) {
          return { note: `${command.url} is not a site the task names`, stop: true };
        }
        yield* invoke("navigate", { url: command.url }, tabId);
        return { stop: true };
      case "find": {
        const found = yield* invoke<unknown>(
          "evaluate",
          { expression: findExpression(command.text) },
          tabId,
        );
        const matches = Array.isArray(found) ? found.filter(Predicate.isString) : [];
        return {
          note: matches.length
            ? `find "${command.text}":\n${matches.map((match) => `… ${match} …`).join("\n")}`
            : `find "${command.text}": not on the page`,
        };
      }
    }
  });

  const work = Effect.gen(function* () {
    const conversation = yield* openHelper(BROWSER_HELPER_PROMPT);
    let view = yield* readPage;
    let message = `<task>\n${input.task}\n</task>\n<page>\n${describeView(view, undefined)}\n</page>`;
    let failures = 0;
    const typed: { field?: PageElement } = {};
    while (true) {
      const now = yield* Clock.currentTimeMillis;
      if (turns >= MAX_TURNS || now - startedAt > MAX_MS) {
        return {
          result: { status: "stuck", answer: "It took too many steps." } as const,
          url: view.url,
        };
      }
      const answer = yield* conversation.ask(message);
      turns++;
      usage = {
        inputTokens: usage.inputTokens + answer.usage.inputTokens,
        cachedTokens: usage.cachedTokens + answer.usage.cachedTokens,
        outputTokens: usage.outputTokens + answer.usage.outputTokens,
      };
      const { commands, unknown } = parseCommands(answer.text);
      const notes = unknown.map((line) => `not a command: ${line}`);
      let failed = commands.length === 0;
      if (failed) {
        notes.push("Nothing was carried out.");
      }
      let acted = false;
      for (const [index, command] of commands.entries()) {
        // An answer written before its steps ran is a guess about a page nobody has read.
        if (command.kind === "done" && acted) {
          notes.push("done was not accepted: read the page below, then reply done with the answer");
          break;
        }
        if (command.kind === "done" && command.text === "") {
          failed = true;
          notes.push("done needs the answer after it");
          break;
        }
        acted ||= command.kind !== "find";
        const step: Step = yield* perform(command, view, typed).pipe(
          Effect.catch((error) => {
            if (isFinal(error)) return Effect.fail(error);
            failed = true;
            return Effect.succeed({
              note: `${command.kind} failed: ${error.message.slice(0, 200)}`,
              stop: true,
            });
          }),
        );
        if ("end" in step) return { result: step.end, url: view.url };
        if (step.note !== undefined) notes.push(step.note);
        if (step.stop === true) {
          const skipped = commands.slice(index + 1).map(({ kind }) => kind);
          if (skipped.length > 0) notes.push(`not carried out yet: ${skipped.join(", ")}`);
          break;
        }
      }
      failures = failed ? failures + 1 : 0;
      if (failures >= MAX_FAILURES) {
        return {
          result: { status: "stuck", answer: notes.at(-1) ?? "No usable answer." } as const,
          url: view.url,
        };
      }
      yield* Effect.sleep(SETTLE_MS);
      const next = yield* readPage;
      message = [
        ...(notes.length > 0 ? [`<results>\n${notes.join("\n")}\n</results>`] : []),
        `<page>\n${describeView(next, view)}\n</page>`,
        // Without it the small model tends to end in prose, which costs another turn.
        "Reply with commands. If the whole task is finished: done, then the answer",
      ].join("\n");
      view = next;
    }
  });

  const { result, url } = yield* work.pipe(
    Effect.scoped,
    Effect.ensuring(
      Effect.suspend(() =>
        Effect.logInfo("Browser helper finished").pipe(Effect.annotateLogs({ turns, ...usage })),
      ),
    ),
  );
  const pageText =
    result.status === "done"
      ? yield* invoke<unknown>(
          "evaluate",
          { expression: '(document.body?.innerText ?? "").slice(0, 60000)' },
          tabId,
        ).pipe(
          Effect.map((text) => (Predicate.isString(text) ? evidenceFor(result.answer, text) : "")),
          Effect.orElseSucceed(() => ""),
        )
      : "";
  return {
    ...result,
    ...(pageText === "" ? {} : { pageText }),
    url,
    tabId,
  } satisfies BrowserTaskResult;
});

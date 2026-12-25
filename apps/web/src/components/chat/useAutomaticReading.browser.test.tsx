import { MessageId, RunId, type OrchestrationV2Run } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import type { TimelineEntry } from "../../session-logic";
import { readAloudController } from "../../speech/readAloud";
import { useAutomaticReading } from "./useAutomaticReading";

const WRITTEN_AT = "2026-12-25T12:00:00.000Z";

const run = (id: string, status: OrchestrationV2Run["status"]) => ({ id: RunId.make(id), status });

function said(runId: string, id: string, text: string, streaming = false): TimelineEntry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: WRITTEN_AT,
    message: {
      id: MessageId.make(id),
      role: "assistant",
      text,
      runId: RunId.make(runId),
      createdAt: WRITTEN_AT,
      updatedAt: WRITTEN_AT,
      streaming,
    },
  };
}

type Shown = Omit<Parameters<typeof useAutomaticReading>[0], "behind"> & { behind?: boolean };

function Thread({ shown }: { shown: Shown }) {
  useAutomaticReading({ behind: false, ...shown });
  return null;
}

/** An open thread, and the replies it asked to have read. */
async function openThread(first: Shown) {
  await using resources = new AsyncDisposableStack();
  const readNext = resources.use(
    vi.spyOn(readAloudController, "readNext").mockResolvedValue(undefined),
  );
  const screen = resources.use(await render(<Thread shown={first} />));
  const owned = resources.move();
  return {
    show: (next: Shown) => screen.rerender(<Thread shown={next} />),
    asked: () => readNext.mock.calls.map(([id, text]) => [id, text]),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

it("reads what a turn ends with, also when the next turn starts at once", async () => {
  const thinking = said("one", "a", "I will look.");
  await using thread = await openThread({
    key: "local:t",
    runs: [run("one", "running")],
    entries: [thinking, said("one", "b", "It is", true)],
  });
  expect(thread.asked()).toEqual([]);

  const entries = [thinking, said("one", "b", "It is done.")];
  await thread.show({
    key: "local:t",
    runs: [run("one", "completed"), run("two", "running")],
    entries,
  });
  expect(thread.asked()).toEqual([["local:t:b", "It is done."]]);

  // The turn is over once, however often the thread is drawn again.
  await thread.show({
    key: "local:t",
    runs: [run("one", "completed"), run("two", "completed")],
    entries: [...entries, said("two", "c", "And this.")],
  });
  expect(thread.asked()).toEqual([
    ["local:t:b", "It is done."],
    ["local:t:c", "And this."],
  ]);
});

it("waits for the last words of a turn that is already over", async () => {
  await using thread = await openThread({
    key: "local:t",
    runs: [run("one", "waiting")],
    entries: [],
  });
  const runs = [run("one", "completed")];
  await thread.show({ key: "local:t", runs, entries: [said("one", "a", "Nearly", true)] });
  expect(thread.asked()).toEqual([]);
  await thread.show({ key: "local:t", runs, entries: [said("one", "a", "Nearly there.")] });
  expect(thread.asked()).toEqual([["local:t:a", "Nearly there."]]);
});

it("reads nothing that ended before the thread was opened, or that did not end well", async () => {
  const over = {
    runs: [run("one", "completed"), run("two", "failed"), run("three", "interrupted")],
    entries: [said("one", "a", "Old."), said("two", "b", "Broken."), said("three", "c", "Cut.")],
  };
  await using thread = await openThread({ key: "local:t", ...over });
  await thread.show({
    key: "local:t",
    runs: over.runs.slice(1).map(({ id }) => ({ id, status: "running" as const })),
    entries: over.entries,
  });
  await thread.show({ key: "local:t", ...over });
  // Another thread under the same editor, whose cached copy still shows its turn under way.
  await thread.show({
    key: "local:u",
    behind: true,
    runs: [run("one", "running")],
    entries: over.entries,
  });
  await thread.show({ key: "local:u", ...over });
  expect(thread.asked()).toEqual([]);
});

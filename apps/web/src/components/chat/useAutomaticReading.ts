import type { OrchestrationV2Run, RunId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { getClientSettings } from "../../hooks/useSettings";
import type { TimelineEntry } from "../../session-logic";
import { readAloudController } from "../../speech/readAloud";
import { deriveTerminalAssistantMessageIds } from "./MessagesTimeline.logic";
import { toastReadAloudError } from "./ReadAloudButton";

const UNDER_WAY: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

/** The message that ends a run, once it is written; the timeline picks the same one. */
function finishedReply(entries: ReadonlyArray<TimelineEntry>, runId: RunId) {
  const terminal = deriveTerminalAssistantMessageIds(entries);
  const reply = entries.findLast(
    (entry) =>
      entry.kind === "message" && entry.message.runId === runId && terminal.has(entry.message.id),
  );
  return reply?.kind === "message" && !reply.message.streaming ? reply.message : null;
}

/**
 * Has the open thread's replies read aloud as they arrive, where the settings ask for it. Only a
 * turn seen under way here counts, so opening a thread reads nothing that ended before.
 */
export function useAutomaticReading(thread: {
  readonly key: string;
  /** See isDetailBehindShell. */
  readonly behind: boolean;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>;
  /** The thread's entries before any are hidden. */
  readonly entries: ReadonlyArray<TimelineEntry>;
}) {
  const { key, behind, runs, entries } = thread;
  const gt = useGT();
  const seenRef = useRef({ key, underWay: new Set<RunId>() });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Starts the read-aloud player when a turn of the thread ends; nothing here renders from it.
  useEffect(() => {
    if (seenRef.current.key !== key) seenRef.current = { key, underWay: new Set() };
    // A cached copy still shows turns under way that ended while the thread was closed.
    if (behind) return;
    const { underWay } = seenRef.current;
    for (const { id: runId, status } of runs) {
      if (UNDER_WAY.has(status)) underWay.add(runId);
      else if (status !== "completed") underWay.delete(runId);
      else if (underWay.has(runId)) {
        const reply = finishedReply(entries, runId);
        // The turn can be over before its last message is; that one comes with other entries.
        if (!reply) continue;
        underWay.delete(runId);
        const id = `${key}:${reply.id}`;
        void readAloudController
          .readNext(id, reply.text, () => getClientSettings().readAloud)
          .then(() => toastReadAloudError(id, gt`Could not read aloud`));
      }
    }
  }, [key, behind, runs, entries, gt]);
}

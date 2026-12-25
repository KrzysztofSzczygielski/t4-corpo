import { useEffect } from "react";
import { useOwnerWindow } from "../lib/ownerWindow";

/**
 * Loads the dictation model while a message may still be spoken rather than typed: once its editor
 * can record, and whenever its window is used again. Otherwise the first words wait for the model,
 * and those after them until it catches up. `prewarm` repeats itself no more than it needs to.
 */
export function useWarmDictation(ready: boolean, prewarm: () => void) {
  const view = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Loads the environment's model before the first click, and again after it was unloaded.
  useEffect(() => {
    if (!ready) return;
    prewarm();
    view.addEventListener("focus", prewarm);
    return () => view.removeEventListener("focus", prewarm);
  }, [ready, prewarm, view]);
}

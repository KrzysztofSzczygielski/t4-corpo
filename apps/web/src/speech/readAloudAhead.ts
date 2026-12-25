import type { ReadAloudSettings } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { useEffect } from "react";
import { useClientSettings } from "../hooks/useSettings";
import { useOwnerWindow } from "../lib/ownerWindow";
import { usePreparedConnection } from "../state/session";
import { readAloudController, warmReadAloud } from "./readAloud";

/** Opening a thread shows several replies in a row, and one may be shown word by word. */
const SETTLE_MS = 300;
/** Markdown that holds the opening made ahead whole, so nothing written after it changes it. */
export const WRITTEN_OPENING_CHARS = 400;

type ShownReply = { readonly text: string; readonly writtenAt: string };
const shown = new Map<string, ShownReply>();
let settling: ReturnType<typeof setTimeout> | undefined;

const useConnected = (settings: ReadAloudSettings) =>
  Option.isSome(
    usePreparedConnection(settings.provider === "local" ? settings.environmentId : null),
  );

/**
 * Loads the environment's local voice as soon as it can be reached, long before the first click,
 * and again whenever this window is used after the voice may have been unloaded.
 */
export function useWarmReadAloud(settings: ReadAloudSettings) {
  const connected = useConnected(settings);
  const view = useOwnerWindow();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Asks the environment to load its voice; nothing here waits for it.
  useEffect(() => {
    if (!connected) return;
    const warm = () => warmReadAloud(settings);
    warm();
    view.addEventListener("focus", warm);
    return () => view.removeEventListener("focus", warm);
  }, [connected, settings, view]);
}

/** Has the newest reply on screen made into speech ahead, so reading it starts at once. */
export function useReadAloudAhead(id: string, reply: ShownReply, settings: ReadAloudSettings) {
  const connected = useConnected(settings);
  const { text, writtenAt } = reply;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Tells the environment which reply is on screen, for it to prepare.
  useEffect(() => {
    if (!connected) return;
    shown.set(id, { text, writtenAt });
    clearTimeout(settling);
    settling = setTimeout(() => {
      let newest: ShownReply | undefined;
      for (const entry of shown.values())
        if (!newest || entry.writtenAt > newest.writtenAt) newest = entry;
      if (newest) void readAloudController.makeAhead(newest.text, settings);
    }, SETTLE_MS);
    return () => {
      shown.delete(id);
    };
  }, [connected, id, text, writtenAt, settings]);
}

/** For a reply still being written, from its first paragraph on: its button is not there yet. */
export function ReadAloudAhead(props: ShownReply & { readonly id: string }) {
  const settings = useClientSettings((value) => value.readAloud);
  useReadAloudAhead(props.id, props, settings);
  return null;
}

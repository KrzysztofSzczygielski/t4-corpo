import { useEffect } from "react";

import { getClientSettings, useClientSettings } from "../hooks/useSettings";
import { useOwnerWindow } from "../lib/ownerWindow";
import { chooseRecordingMicrophone, listAudioInputs } from "./browserMicrophones";
import {
  closeStream,
  tapMicrophone,
  type MicrophoneTap,
  type OpenMicrophone,
} from "./openMicrophone";
import { requestMicrophone } from "./requestMicrophone";

/** A look at another program does not close the microphone, which would then open again. */
const CLOSE_AFTER_MS = 15_000;

type ReadyMicrophone = {
  readonly microphoneId: string;
  /** For System default, the device that was behind it. */
  readonly device: string | undefined;
  readonly stream: MediaStream;
  /** Null while a recording uses the microphone, and until it can take another. */
  tap: MicrophoneTap | null;
  used: boolean;
};

let ready: ReadyMicrophone | null = null;
/** Windows in use that can dictate. */
let windows = 0;
let closing: ReturnType<typeof setTimeout> | undefined;
let prepared = Promise.resolve();

function setMuted(stream: MediaStream, muted: boolean): void {
  for (const track of stream.getAudioTracks()) track.enabled = !muted;
}

function close(microphone: ReadyMicrophone): void {
  if (ready === microphone) ready = null;
  microphone.tap?.close();
  microphone.tap = null;
  closeStream(microphone.stream);
}

/** Leaves the microphone that a recording would use now open, muted and with a free tap. */
async function prepare(): Promise<void> {
  // Only a click may ask for the microphone.
  const permission = await navigator.permissions.query({ name: "microphone" as PermissionName });
  if (permission.state !== "granted") return;
  const microphoneId = await chooseRecordingMicrophone();
  const device = (await listAudioInputs()).find(
    ({ deviceId }) => deviceId === (microphoneId || "default"),
  )?.label;
  if (
    ready &&
    !ready.used &&
    !(ready.stream.active && ready.microphoneId === microphoneId && ready.device === device)
  )
    close(ready);
  if (windows === 0) return;
  if (!ready) {
    const stream = await requestMicrophone(microphoneId);
    setMuted(stream, true);
    // Left while it was opening.
    if (windows === 0) return closeStream(stream);
    const opened: ReadyMicrophone = { microphoneId, device, stream, tap: null, used: false };
    for (const track of stream.getTracks())
      track.addEventListener("ended", () => close(opened), { once: true });
    ready = opened;
  }
  const microphone = ready;
  if (microphone.used || microphone.tap) return;
  const tap = await tapMicrophone(microphone.stream);
  if (ready === microphone) microphone.tap = tap;
  else tap.close();
}

// One at a time, so that two never open the same microphone.
function refresh(): void {
  prepared = prepared.then(prepare).catch(() => undefined);
}

/** A window that can dictate is in use until the returned function is called. */
function holdMicrophoneReady(): () => void {
  windows += 1;
  clearTimeout(closing);
  if (windows === 1) navigator.mediaDevices.addEventListener("devicechange", refresh);
  refresh();
  return () => {
    windows -= 1;
    if (windows > 0) return;
    navigator.mediaDevices.removeEventListener("devicechange", refresh);
    closing = setTimeout(
      () => {
        if (ready && !ready.used) close(ready);
      },
      getClientSettings().voiceMicrophoneReady ? CLOSE_AFTER_MS : 0,
    );
  };
}

/**
 * The microphone kept ready, heard from this moment on. Null when there is none, so it has to be
 * opened: through a remote desktop that takes a second or two, in which nothing is heard.
 */
export function takeReadyMicrophone(): OpenMicrophone | null {
  const microphone = ready;
  if (!microphone?.tap) return null;
  const { microphoneId, stream, tap } = microphone;
  microphone.tap = null;
  microphone.used = true;
  setMuted(stream, false);
  tap.listen();
  return {
    microphoneId,
    stream,
    node: tap.node,
    live: tap.live,
    close: () => {
      tap.close();
      setMuted(stream, true);
      microphone.used = false;
      if (windows === 0) close(microphone);
      else refresh();
    },
  };
}

/**
 * While this window is in use, keeps the microphone open for people who turned that on. It stays
 * muted until dictation starts, which then hears the first word.
 */
export function useReadyMicrophone(canDictate: boolean): void {
  const view = useOwnerWindow();
  const keep = useClientSettings((settings) => settings.voiceMicrophoneReady) && canDictate;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the microphone, which every editor shares, only while this editor's window has focus
  useEffect(() => {
    if (!keep) return;
    let release: (() => void) | null = null;
    // An embedded page takes the focus from the window but not from its document.
    const follow = () => {
      const used = view.document.hasFocus();
      if (used === (release !== null)) return;
      release?.();
      release = used ? holdMicrophoneReady() : null;
    };
    follow();
    view.addEventListener("focus", follow);
    view.addEventListener("blur", follow);
    return () => {
      view.removeEventListener("focus", follow);
      view.removeEventListener("blur", follow);
      release?.();
    };
  }, [keep, view]);
}

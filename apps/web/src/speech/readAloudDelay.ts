import { getClientSettings } from "../hooks/useSettings";

/** About how much later than the picture a Remote Desktop client plays the sound. */
const REMOTE_DESKTOP_DELAY_MS = 120;
/** What Windows names the output of a Remote Desktop session, here in English and Polish. */
const REMOTE_DESKTOP_OUTPUT = /^(?:\S+ - )?(?:remote audio|audio zdalne)$/i;

let detected = 0;

/** Milliseconds the highlight waits for its sound unless the listener set it. */
export const automaticHighlightDelay = () => detected;

/** Looks up which output plays; best effort, as browsers may hide the names of devices. */
export async function detectHighlightDelay() {
  const devices = await navigator.mediaDevices?.enumerateDevices().catch(() => []);
  const outputs = devices?.filter((device) => device.kind === "audiooutput") ?? [];
  const output = outputs.find((device) => device.deviceId === "default") ?? outputs[0];
  detected = output && REMOTE_DESKTOP_OUTPUT.test(output.label) ? REMOTE_DESKTOP_DELAY_MS : 0;
}

/** Seconds the highlight waits for its sound now. */
export const highlightDelaySeconds = () =>
  (getClientSettings().readAloud.highlightDelay ?? detected) / 1000;

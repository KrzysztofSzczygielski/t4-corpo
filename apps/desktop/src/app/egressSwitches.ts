import type { EgressAllowlist } from "@t3tools/shared/egressPolicy";

/**
 * T4: Chromium switches that keep every session, preview tabs included, to loopback and the
 * allowlist. Unlisted hosts do not resolve, IP literals too, so requests fail before connecting.
 * With a system proxy the proxy's own host must be listed, or nothing loads.
 */
export function egressSwitches(
  allowlist: EgressAllowlist,
): ReadonlyArray<readonly [name: string, value?: string]> {
  const excluded = ["localhost", "*.localhost", "127.0.0.1", "[::1]", ...allowlist];
  return [
    [
      "host-resolver-rules",
      ["MAP * ~NOTFOUND", ...excluded.map((host) => `EXCLUDE ${host}`)].join(", "),
    ],
    // Component updates, field trials and similar traffic Chromium starts on its own.
    ["disable-background-networking"],
    ["disable-component-update"],
    // WebRTC can reach a peer by address over UDP without resolving a name.
    ["force-webrtc-ip-handling-policy", "disable_non_proxied_udp"],
  ];
}

/**
 * T4: which network addresses the app may contact. Loopback is always allowed; every other host
 * is refused unless an administrator lists it. Pure functions only, so this can run anywhere.
 */
import { normalizeHostname } from "./hostClassification.ts";

/** Entries are exact hosts (`ai.example.com`) or subdomain wildcards (`*.example.com`). */
export type EgressAllowlist = ReadonlyArray<string>;

const HOST_ENTRY = /^(?:\*\.)?[a-z\d_](?:[a-z\d_.-]*[a-z\d_])?$|^[\da-f:.]*:[\da-f:.]*$/u;

export function isLoopbackHost(rawHost: string): boolean {
  const host = normalizeHostname(rawHost);
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") return true;
  const ipv4 = host.startsWith("::ffff:") ? host.slice("::ffff:".length) : host;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(ipv4);
}

/** Reads the allowlist document. Anything malformed throws, so callers can fail closed. */
export function parseEgressAllowlist(json: string): EgressAllowlist {
  const document: unknown = JSON.parse(json.replace(/^\uFEFF/u, ""));
  const hosts =
    typeof document === "object" && document !== null && "hosts" in document
      ? document.hosts
      : undefined;
  if (!Array.isArray(hosts)) throw new Error('Expected {"hosts": ["host.example.com"]}.');
  return hosts.map((entry: unknown) => {
    const host = typeof entry === "string" ? normalizeHostname(entry.trim()) : "";
    // `*` or `*.com` would quietly turn the guard off.
    if (!HOST_ENTRY.test(host) || (host.startsWith("*.") && !host.slice(2).includes("."))) {
      throw new Error(`Invalid host in the allowlist: ${JSON.stringify(entry)}`);
    }
    return host;
  });
}

export function isEgressAllowed(rawHost: string, allowlist: EgressAllowlist): boolean {
  if (isLoopbackHost(rawHost)) return true;
  const host = normalizeHostname(rawHost);
  return (
    host !== "" &&
    allowlist.some((entry) =>
      entry.startsWith("*.") ? host.endsWith(entry.slice(1)) : host === entry,
    )
  );
}

/** For a browser session: local schemes load, network schemes go through the allowlist. */
export function isEgressUrlAllowed(rawUrl: string, allowlist: EgressAllowlist): boolean {
  try {
    const url = new URL(rawUrl);
    return /^(?:https?|wss?|ftp):$/u.test(url.protocol)
      ? isEgressAllowed(url.hostname, allowlist)
      : true;
  } catch {
    return false;
  }
}

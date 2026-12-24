// oxlint-disable effecttsgo/node-builtin-import -- Must be in place before any runtime opens a socket.
// oxlint-disable effecttsgo/extends-native-error, effecttsgo/global-console -- Same reason.
// oxlint-disable t3code/no-global-process-runtime -- Same: this runs before the Effect runtime.
/**
 * T4: refuses this process's connections to hosts outside the allowlist. Child processes have
 * their own sockets; the server's `process/childNetworkBlock.ts` handles those.
 */
import * as NodeDgram from "node:dgram";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";

import { type EgressAllowlist, isEgressAllowed, parseEgressAllowlist } from "./egressPolicy.ts";

/** Absolute and admin-writable only: an environment variable could be changed by any program. */
export const egressAllowlistPath = (platform: NodeJS.Platform = process.platform): string =>
  platform === "win32"
    ? "C:\\Program Files\\T4\\allowed-hosts.json"
    : platform === "darwin"
      ? "/Library/Application Support/T4/allowed-hosts.json"
      : "/etc/t4/allowed-hosts.json";

/** No file means nothing but loopback. An unreadable or invalid file means the same. */
export function readEgressAllowlist(path = egressAllowlistPath()): EgressAllowlist {
  try {
    return parseEgressAllowlist(NodeFS.readFileSync(path, "utf8"));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`[t4] Ignoring ${path}; only local connections are allowed.`, cause);
    }
    return [];
  }
}

export class EgressBlockedError extends Error {
  readonly code = "ERR_T4_EGRESS_BLOCKED";
  constructor(host: string) {
    super(`T4 blocked a connection to ${host}: the host is not on the allowlist.`);
    this.name = "EgressBlockedError";
  }
}

/** The remote host of a `socket.connect(...)` call, or null for a pipe or Unix socket. */
function connectHost(args: ReadonlyArray<unknown>): string | null {
  // `net.connect` hands over its already normalized `[options, callback]` as one array.
  const first = Array.isArray(args[0]) ? (args[0] as ReadonlyArray<unknown>)[0] : args[0];
  if (typeof first === "object" && first !== null) {
    const options = first as { path?: unknown; host?: unknown };
    if (typeof options.path === "string" && options.path !== "") return null;
    return typeof options.host === "string" && options.host !== "" ? options.host : "localhost";
  }
  if (typeof first === "string" && !/^\d+$/u.test(first)) return null;
  return typeof args[1] === "string" ? args[1] : "localhost";
}

let active: EgressAllowlist | undefined;
let unguardedConnect: ((...args: Array<unknown>) => NodeNet.Socket) | undefined;

/**
 * Opens a connection without the check above. Only for the proxy that serves child processes,
 * which decides about each host itself.
 */
export function connectUnguarded(host: string, port: number): NodeNet.Socket {
  const socket = new NodeNet.Socket();
  return unguardedConnect === undefined
    ? socket.connect({ host, port })
    : unguardedConnect.call(socket, { host, port });
}

export function installEgressGuard(allowlist: EgressAllowlist = readEgressAllowlist()): void {
  const installed = active !== undefined;
  active = allowlist;
  if (installed) return;

  const allowed = (host: string) => isEgressAllowed(host, active ?? []);
  const socket = NodeNet.Socket.prototype as unknown as {
    connect: (...args: Array<unknown>) => NodeNet.Socket;
  };
  const connect = socket.connect;
  unguardedConnect = connect;
  socket.connect = function (this: NodeNet.Socket, ...args) {
    const host = connectHost(args);
    if (host === null || allowed(host)) return connect.apply(this, args);
    // Fail as a DNS lookup would. Destroying the socket here instead makes Node 24's `tls.connect`
    // throw before its caller can listen for `error`, which ends the process.
    const lookup = (_name: string, _options: unknown, done: (error: Error) => void) =>
      process.nextTick(done, new EgressBlockedError(host));
    return connect.call(this, { host: "blocked.invalid", port: 1, lookup });
  };

  const datagram = NodeDgram.Socket.prototype as unknown as {
    send: (...args: Array<unknown>) => void;
    connect: (...args: Array<unknown>) => void;
  };
  const send = datagram.send;
  datagram.send = function (this: NodeDgram.Socket, ...args) {
    const host = args.slice(1).find((arg) => typeof arg === "string");
    if (host !== undefined && !allowed(host)) throw new EgressBlockedError(host);
    return send.apply(this, args);
  };
  const datagramConnect = datagram.connect;
  datagram.connect = function (this: NodeDgram.Socket, ...args) {
    const host = typeof args[1] === "string" ? args[1] : "localhost";
    if (!allowed(host)) throw new EgressBlockedError(host);
    return datagramConnect.apply(this, args);
  };
}

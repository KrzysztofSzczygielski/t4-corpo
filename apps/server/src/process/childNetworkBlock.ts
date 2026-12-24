// oxlint-disable effecttsgo/node-builtin-import -- A loopback proxy and a spawn hook sit below the Effect runtime.
/**
 * T4: points children at a loopback proxy that connects only to allowlisted hosts. NOT a sandbox:
 * programs can ignore the variables, as Windows PowerShell 5.1 and `ssh` do.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import type * as NodeStream from "node:stream";

import { connectUnguarded, readEgressAllowlist } from "@t3tools/shared/egressGuard";
import { isEgressAllowed } from "@t3tools/shared/egressPolicy";

/** Nothing listens on the discard port, so children stay offline until the proxy is up. */
const CLOSED_PROXY = "http://127.0.0.1:9";

let installed = false;
let blocked = true;
let proxyUrl = CLOSED_PROXY;

const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];

/** The environment a child starts with: `env` itself unless the block is on. */
export function childNetworkEnv<Env extends NodeJS.ProcessEnv>(env: Env): Env {
  if (!installed || !blocked) return env;
  const overrides: Record<string, string> = {
    // Local models and T4's own tool server stay reachable.
    NO_PROXY: "localhost,127.0.0.1,::1",
    // Node ignores the proxy variables without this.
    NODE_USE_ENV_PROXY: "1",
  };
  for (const name of PROXY_VARIABLES) overrides[name] = proxyUrl;
  const names = new Set(Object.keys(overrides));
  const next: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (!names.has(name.toUpperCase())) next[name] = value;
  }
  for (const [name, value] of Object.entries(overrides)) {
    next[name] = value;
    // curl reads only the lower-case `http_proxy`.
    if (name.endsWith("_PROXY") && name !== "NODE_USE_ENV_PROXY") next[name.toLowerCase()] = value;
  }
  // git over ssh or git:// has no proxy to go through. A caller's own, stricter list wins.
  next.GIT_ALLOW_PROTOCOL = env.GIT_ALLOW_PROTOCOL ?? "file:http:https";
  return next as Env;
}

/** Turns the block on or off. Connections already open through the proxy are closed on `true`. */
export function setChildNetworkBlocked(value: boolean): void {
  blocked = value;
  if (!value) return;
  const allowlist = readEgressAllowlist();
  for (const [upstream, host] of open) {
    if (!isEgressAllowed(host, allowlist)) upstream.destroy();
  }
}

const open = new Map<NodeNet.Socket, string>();

/** Null when the host may not be contacted. While the block is off, any host may. */
function connect(hostname: string, port: number): NodeNet.Socket | null {
  const host = hostname.replace(/^\[|\]$/gu, "");
  if (blocked && !isEgressAllowed(host, readEgressAllowlist())) return null;
  const upstream = connectUnguarded(host, port);
  open.set(upstream, host);
  upstream.once("close", () => open.delete(upstream));
  return upstream;
}

const REFUSAL = "T4 blocked this connection. The network block for agents is on in Settings.\n";

function onConnect(request: NodeHttp.IncomingMessage, client: NodeStream.Duplex, head: Buffer) {
  client.on("error", () => client.destroy());
  const target = URL.canParse(`http://${request.url}`) ? new URL(`http://${request.url}`) : null;
  const upstream = target && connect(target.hostname, Number(target.port || 80));
  if (!upstream) {
    client.end(
      `HTTP/1.1 403 Blocked by T4\r\nContent-Type: text/plain\r\nContent-Length: ${REFUSAL.length}\r\nConnection: close\r\n\r\n${REFUSAL}`,
    );
    return;
  }
  let connected = false;
  upstream.once("connect", () => {
    connected = true;
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  upstream.on("error", () => {
    if (connected) client.destroy();
    else client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
  upstream.once("close", () => client.destroy());
  client.once("close", () => upstream.destroy());
}

function onRequest(request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) {
  const url = URL.canParse(request.url ?? "") ? new URL(request.url ?? "") : null;
  if (url === null || url.protocol !== "http:") {
    response.writeHead(400).end();
    return;
  }
  const socket = connect(url.hostname, Number(url.port || 80));
  if (socket === null) {
    response.writeHead(403, "Blocked by T4", { "content-type": "text/plain" }).end(REFUSAL);
    return;
  }
  const headers = { ...request.headers };
  delete headers["proxy-connection"];
  delete headers["proxy-authorization"];
  const upstream = NodeHttp.request(
    {
      method: request.method,
      path: `${url.pathname}${url.search}`,
      headers: { ...headers, host: url.host, connection: "close" },
      createConnection: () => socket,
    },
    (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
      reply.on("error", () => response.destroy());
    },
  );
  upstream.on("error", () => {
    if (response.headersSent) response.destroy();
    else response.writeHead(502).end();
  });
  response.once("close", () => upstream.destroy());
  request.pipe(upstream);
}

/**
 * Installs the hook and starts the proxy; the block is on from the first line. `spawn`, `exec`,
 * `execFile` and `fork` all start their child through `ChildProcess.prototype.spawn`, so agents
 * whose environment was captured earlier are covered too. Worker threads and node-pty have their
 * own spawn and call `childNetworkEnv` themselves.
 */
export async function installChildNetworkBlock(): Promise<void> {
  if (installed) return;
  installed = true;
  const prototype = NodeChildProcess.ChildProcess.prototype as unknown as {
    spawn: (options: { envPairs?: Array<string> }) => unknown;
  };
  const spawn = prototype.spawn;
  prototype.spawn = function (options) {
    if (options.envPairs !== undefined) {
      const env = Object.fromEntries(
        options.envPairs.map((pair) => {
          // Windows keeps per-drive folders in names such as `=C:`.
          const split = pair.indexOf("=", 1);
          return [pair.slice(0, split), pair.slice(split + 1)];
        }),
      );
      options.envPairs = Object.entries(childNetworkEnv(env)).map(
        ([name, value]) => `${name}=${value}`,
      );
    }
    return spawn.call(this, options);
  };

  const server = NodeHttp.createServer(onRequest);
  server.on("connect", onConnect);
  server.on("clientError", (_error, socket) => socket.destroy());
  server.unref();
  await new Promise<void>((resolve) => {
    // Without a proxy the closed port stays, so a failure here leaves children offline.
    server.once("error", () => resolve());
    server.listen(0, "127.0.0.1", () => {
      proxyUrl = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
      resolve();
    });
  });
}

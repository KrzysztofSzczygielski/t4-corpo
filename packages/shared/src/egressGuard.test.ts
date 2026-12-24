// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- These are what the guard blocks.
import * as NodeHttp from "node:http";
import * as NodeHttp2 from "node:http2";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";

import { installEgressGuard } from "./egressGuard.ts";
import { isEgressAllowed, isEgressUrlAllowed, parseEgressAllowlist } from "./egressPolicy.ts";

const BLOCKED = "ERR_T4_EGRESS_BLOCKED";

describe("allowlist", () => {
  const list = parseEgressAllowlist('{"hosts":["AI.example.com","*.jira.example"]}');

  it("allows loopback, listed hosts and subdomains of a wildcard", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]", "ai.example.com.", "a.jira.example"]) {
      expect(isEgressAllowed(host, list), host).toBe(true);
    }
  });

  it("refuses everything else, lookalikes included", () => {
    for (const host of [
      "",
      "example.com",
      "ai.example.com.evil.test",
      "evil-ai.example.com",
      "jira.example",
      "eviljira.example",
      "127.0.0.1.evil.test",
      "0.0.0.0",
      "192.168.1.2",
    ]) {
      expect(isEgressAllowed(host, list), host).toBe(false);
    }
  });

  it("refuses network URLs but not local schemes", () => {
    expect(isEgressUrlAllowed("https://evil.test/?q=secret", list)).toBe(false);
    expect(isEgressUrlAllowed("wss://evil.test", list)).toBe(false);
    expect(isEgressUrlAllowed("blob:t4://app/1", list)).toBe(true);
    expect(isEgressUrlAllowed("http://127.0.0.1:3773/", list)).toBe(true);
  });

  it("rejects a document that would open the guard or is malformed", () => {
    for (const json of ["[]", "{}", '{"hosts":["*"]}', '{"hosts":["*.com"]}', '{"hosts":[1]}']) {
      expect(() => parseEgressAllowlist(json), json).toThrow();
    }
  });
});

describe("installed guard", () => {
  const server = NodeHttp.createServer((_request, response) => response.end("ok"));
  let port = 0;
  beforeAll(async () => {
    installEgressGuard([]);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as NodeNet.AddressInfo).port;
  });
  afterAll(() => void server.close());

  const failure = (emitter: NodeJS.EventEmitter) =>
    new Promise<string>((resolve) =>
      emitter.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "")),
    );

  it("leaves local connections working", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/`);
    expect(await response.text()).toBe("ok");
  });

  it("blocks fetch, http, https and raw sockets", async () => {
    const error = await fetch("https://example.com/").catch((cause: Error) => cause);
    expect((error as { cause?: { code?: string } }).cause?.code).toBe(BLOCKED);
    expect(await failure(NodeHttp.get("http://example.com/"))).toBe(BLOCKED);
    expect(await failure(NodeHttps.get("https://example.com/"))).toBe(BLOCKED);
    expect(await failure(NodeNet.connect(443, "example.com"))).toBe(BLOCKED);
    expect(await failure(NodeNet.connect({ port: 443, host: "1.1.1.1" }))).toBe(BLOCKED);
  });

  it("blocks an HTTP/2 request", async () => {
    // The session reports `connect` before it notices its socket is gone; the request must fail.
    const session = NodeHttp2.connect("https://example.com/");
    session.on("error", () => undefined);
    expect(await failure(session.request({ ":path": "/" }))).toBe(BLOCKED);
  });

  it("blocks a WebSocket", async () => {
    const socket = new WebSocket("wss://example.com/");
    await new Promise<void>((resolve) => {
      socket.addEventListener("error", () => resolve());
    });
    expect(socket.readyState).not.toBe(WebSocket.OPEN);
  });
});

// oxlint-disable effecttsgo/node-builtin-import -- Exercises real child processes and sockets.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeUtil from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest";

import {
  childNetworkEnv,
  installChildNetworkBlock,
  setChildNetworkBlocked,
} from "./childNetworkBlock.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
// Reserved names never resolve, so an unblocked attempt fails without leaving the machine.
const OUTSIDE = "blocked.invalid";

const run = async (script: string, env?: NodeJS.ProcessEnv) =>
  (await execFile(process.execPath, ["-e", script], { env })).stdout.trim();

/** The status the proxy named by the child's environment answers a CONNECT with. */
const connectStatus = (env: NodeJS.ProcessEnv, target: string) =>
  new Promise<number | undefined>((resolve, reject) => {
    const proxy = new URL(env.HTTPS_PROXY ?? "");
    const request = NodeHttp.request({
      host: proxy.hostname,
      port: proxy.port,
      method: "CONNECT",
      path: target,
    });
    request.once("connect", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    request.once("error", reject);
    request.end();
  });

describe("child network block", () => {
  const local = NodeHttp.createServer((_request, response) => response.end("local ok"));
  let port = 0;

  beforeAll(async () => {
    const before = { HTTP_PROXY: "http://gateway" };
    expect(childNetworkEnv(before)).toBe(before);
    await installChildNetworkBlock();
    await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
    port = (local.address() as NodeNet.AddressInfo).port;
  });
  afterAll(() => {
    local.close();
  });

  it("is on after installing and replaces the child's own proxy settings", async () => {
    const env = { ...process.env, https_proxy: "http://gateway:1", NO_PROXY: "*" };
    const seen = JSON.parse(
      await run(
        "const e=process.env;console.log(JSON.stringify([e.HTTPS_PROXY,e.http_proxy,e.NO_PROXY,e.GIT_ALLOW_PROTOCOL]))",
        env,
      ),
    ) as ReadonlyArray<string>;
    expect(seen[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect(seen).toEqual([seen[0], seen[0], "localhost,127.0.0.1,::1", "file:http:https"]);
  });

  it("refuses outside hosts and keeps this computer reachable", async () => {
    const env = childNetworkEnv({});
    expect(await connectStatus(env, `${OUTSIDE}:443`)).toBe(403);
    expect(await connectStatus(env, `127.0.0.1:${port}`)).toBe(200);
    expect(await run(`fetch("http://127.0.0.1:${port}").then(r=>r.text()).then(console.log)`)).toBe(
      "local ok",
    );
    expect(
      await run(`fetch("http://${OUTSIDE}").then(r=>r.status,e=>"error").then(console.log)`),
    ).toMatch(/^(?:403|error)$/u);
  });

  it("stops git over ssh but never widens a caller's own protocol list", () => {
    expect(childNetworkEnv<NodeJS.ProcessEnv>({}).GIT_ALLOW_PROTOCOL).toBe("file:http:https");
    expect(childNetworkEnv<NodeJS.ProcessEnv>({ GIT_ALLOW_PROTOCOL: "" }).GIT_ALLOW_PROTOCOL).toBe(
      "",
    );
  });

  it("lifts the block for new children and for those started before", async () => {
    const started = childNetworkEnv({});
    setChildNetworkBlocked(false);
    try {
      const env = { HTTPS_PROXY: "http://gateway" };
      expect(childNetworkEnv(env)).toBe(env);
      // 502: the proxy tried to connect and the reserved name did not resolve.
      expect(await connectStatus(started, `${OUTSIDE}:443`)).toBe(502);
    } finally {
      setChildNetworkBlocked(true);
    }
    expect(await connectStatus(started, `${OUTSIDE}:443`)).toBe(403);
  });
});

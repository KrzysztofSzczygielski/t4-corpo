import { describe, expect, it } from "@effect/vitest";

import { egressSwitches } from "./egressSwitches.ts";

describe("egressSwitches", () => {
  it("resolves only loopback and listed hosts", () => {
    const switches = new Map(
      egressSwitches(["ai.example.com", "*.jira.example"]).map(([name, value]) => [name, value]),
    );
    expect(switches.get("host-resolver-rules")).toBe(
      "MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1, EXCLUDE [::1], EXCLUDE ai.example.com, EXCLUDE *.jira.example",
    );
    expect(switches.has("disable-background-networking")).toBe(true);
  });
});

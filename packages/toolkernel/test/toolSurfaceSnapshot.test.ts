import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import type { ToolDef } from "@codepilot/toolkernel/types.js";

function makeEcho(marker: string): ToolDef {
  return {
    name: "echo",
    exposure: "direct",
    description: `echo ${marker}`,
    inputSchema: z.object({ x: z.string().optional() }),
    permission: "read",
    async execute() {
      return { content: marker };
    },
  } as never;
}

describe("ToolRegistry.snapshot (B5 ToolSurface immutability)", () => {
  it("unregistering on the shared registry does not affect the snapshot", () => {
    const shared = new ToolRegistry();
    shared.register(makeEcho("v1"));
    const snap = shared.snapshot();
    shared.unregister("echo");
    expect(shared.get("echo")).toBeUndefined();
    expect(snap.get("echo")?.description).toBe("echo v1");
  });

  it("re-registration with a new schema does not affect the snapshot (wire/execution coherence)", () => {
    const shared = new ToolRegistry();
    shared.register(makeEcho("v1"));
    const snap = shared.snapshot();
    // MCP list_changed re-registration: same name, different definition.
    shared.unregister("echo");
    shared.register(makeEcho("v2"));
    expect(shared.get("echo")?.description).toBe("echo v2");
    // The snapshot still resolves v1 — a call the model issued against the
    // v1 schema executes the v1 definition, never the replacement.
    expect(snap.get("echo")?.description).toBe("echo v1");
  });

  it("new tools registered after the snapshot are invisible to it", () => {
    const shared = new ToolRegistry();
    const snap = shared.snapshot();
    shared.register(makeEcho("late"));
    expect(snap.get("echo")).toBeUndefined();
    expect(shared.get("echo")).toBeDefined();
  });

  it("snapshot names/all are populated at copy time", () => {
    const shared = new ToolRegistry();
    shared.register(makeEcho("a"));
    const snap = shared.snapshot();
    expect(snap.names()).toEqual(["echo"]);
    expect(snap.all()).toHaveLength(1);
  });
});

// suggest_mode: model-proposed mode switch; approval is the PermissionCard
// path (tested via PermissionEngine). Execute only emits mode_request after
// permission was already granted.

import { describe, it, expect } from "vitest";
import { suggestModeTool } from "../src/suggestMode.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    cwd: "/w",
    artifact: async () => "a",
    readArtifact: async () => "",
    ...over,
  } as ToolContext;
}

/** Parse the mode_request block the agent loop consumes. */
function modeRequest(blocks: Array<{ type: string; text: string }> | undefined) {
  const b = blocks?.find((x) => x.type === "text");
  return b
    ? (JSON.parse(b.text) as {
        type: string;
        mode?: string;
        rememberAuto?: boolean;
      })
    : null;
}

describe("suggest_mode", () => {
  it("no-ops when already in the target mode", async () => {
    const tool = { ...suggestModeTool, currentMode: () => "plan" as const };
    const r = await tool.execute({ mode: "plan", reason: "x" }, ctx());
    expect(r.content).toMatch(/Already in plan/);
    expect(r.blocks).toBeUndefined();
  });

  it("emits a mode_request once permission is granted (execute path)", async () => {
    const tool = { ...suggestModeTool, currentMode: () => "agent" as const };
    const r = await tool.execute({ mode: "plan", reason: "big task" }, ctx());
    const mr = modeRequest(r.blocks);
    expect(mr?.type).toBe("mode_request");
    expect(mr?.mode).toBe("plan");
  });
});

describe("suggest_mode permission preflight", () => {
  const tool = suggestModeTool;

  it("asks by default (PermissionCard path)", () => {
    const eng = new PermissionEngine({ permissionMode: "ask" });
    expect(eng.preflight(tool, { mode: "plan", reason: "r" })).toBe("ask");
  });

  it("auto-allows when autoAcceptModeSuggestions is on", () => {
    const eng = new PermissionEngine({ permissionMode: "ask" });
    eng.setAutoAcceptModeSuggestions(true);
    const r = eng.preflight(tool, { mode: "plan", reason: "r" });
    expect(r).toEqual(
      expect.objectContaining({
        decision: "allow",
        reason: expect.stringMatching(/auto-accept/i),
      }),
    );
  });

  it("auto-allows after an Always session grant", () => {
    const eng = new PermissionEngine({ permissionMode: "ask" });
    eng.addSessionRule(PermissionEngine.suggestRule(tool, { mode: "plan", reason: "r" }), "allow");
    const r = eng.preflight(tool, { mode: "agent", reason: "other" });
    expect(r).toEqual(expect.objectContaining({ decision: "allow" }));
  });

  it("auto-allows under yolo", () => {
    const eng = new PermissionEngine({ permissionMode: "yolo" });
    expect(eng.preflight(tool, { mode: "plan", reason: "r" })).toEqual(expect.objectContaining({ decision: "allow" }));
  });

  it("buildRequest explains the mode switch", () => {
    const eng = new PermissionEngine({ permissionMode: "ask" });
    const req = eng.buildRequest("p1", tool, {
      mode: "plan",
      reason: "need a design first",
    });
    expect(req.reason).toMatch(/Switch collaboration mode to plan/);
    expect(req.reason).toMatch(/Always allow/);
    expect(req.reason).toMatch(/need a design first/);
  });
});

describe("plan action=done permission preflight", () => {
  it("asks for plan done; update stays read-auto-allow", async () => {
    const { planTool } = await import("../src/plan.js");
    const eng = new PermissionEngine({ permissionMode: "ask" });
    expect(eng.preflight(planTool, { action: "done", summary: "ship" })).toBe("ask");
    expect(
      eng.preflight(planTool, {
        action: "update",
        steps: [{ title: "a", status: "pending" }],
      }),
    ).toEqual(expect.objectContaining({ decision: "allow" }));
  });
});

import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  buildClassificationInput,
  createPromptPermissionClassifier,
  parseClassification,
} from "@codepilot/permissions/permissionClassifier.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ToolDef } from "@codepilot/toolkernel/types.js";

function makeTool(name: string, perm: "read" | "write" | "execute" | "network"): ToolDef {
  return {
    name,
    description: "test",
    inputSchema: z.object({}),
    permission: perm,
    async execute() {
      return { content: "ok" };
    },
  };
}

describe("parseClassification", () => {
  it("parses allow / deny / uncertain", () => {
    expect(parseClassification('{"decision":"allow"}')).toEqual({ decision: "allow" });
    expect(parseClassification('{"decision":"deny","reason":"drops a tree"}')).toEqual({
      decision: "deny",
      reason: "drops a tree",
    });
    expect(parseClassification('{"decision":"uncertain"}')).toEqual({ decision: "uncertain" });
  });

  it("tolerates markdown fences and stray prose", () => {
    expect(parseClassification('Here you go:\n```json\n{"decision":"allow"}\n```')).toEqual({
      decision: "allow",
    });
  });

  it("falls back to uncertain for unparseable / unknown replies", () => {
    expect(parseClassification("not json at all")).toEqual({ decision: "uncertain" });
    expect(parseClassification('{"decision":"maybe"}')).toEqual({ decision: "uncertain" });
    expect(parseClassification("{bad json")).toEqual({ decision: "uncertain" });
  });

  it("supplies a default reason when deny omits one", () => {
    const r = parseClassification('{"decision":"deny"}');
    expect(r.decision).toBe("deny");
    expect((r as { reason: string }).reason).toMatch(/refused/i);
  });

  it("a low-confidence allow is no decision at all: it normalizes to uncertain with the demotion on record", () => {
    const r = parseClassification('{"decision":"allow","confidence":0.5,"evidence":"user: run tests"}');
    expect(r.decision).toBe("uncertain");
    expect((r as { demotedFrom?: string }).demotedFrom).toBe("allow");
    expect((r as { confidence?: number }).confidence).toBe(0.5);
  });

  it("a low-confidence deny demotes likewise — the reviewer said it was guessing", () => {
    const r = parseClassification('{"decision":"deny","reason":"maybe bad","confidence":0.3}');
    expect(r.decision).toBe("uncertain");
    expect((r as { demotedFrom?: string }).demotedFrom).toBe("deny");
  });

  it("a confident verdict passes with confidence and evidence attached", () => {
    const r = parseClassification('{"decision":"allow","confidence":0.9,"evidence":"tool bash(npm test) → ok"}');
    expect(r).toEqual({ decision: "allow", confidence: 0.9, evidenceCited: "tool bash(npm test) → ok" });
  });

  it("a missing confidence field passes through — half-followed schemas must not disable every verdict", () => {
    expect(parseClassification('{"decision":"allow"}')).toEqual({ decision: "allow" });
  });

  it("out-of-range confidence is treated as absent, not as low", () => {
    const r = parseClassification('{"decision":"allow","confidence":7}');
    expect(r).toEqual({ decision: "allow" });
  });

  it("the floor boundary itself still counts as a decision", () => {
    const r = parseClassification('{"decision":"allow","confidence":0.6}');
    expect(r.decision).toBe("allow");
  });
});

describe("createPromptPermissionClassifier", () => {
  it("maps the resolver's JSON to a verdict", async () => {
    const c = createPromptPermissionClassifier(async () => '{"decision":"allow"}');
    const r = await c.classify(
      buildClassificationInput(makeTool("bash", "execute"), "npm test", "/repo"),
    );
    expect(r).toEqual({ decision: "allow" });
  });

  it("fails safe to uncertain when the resolver throws", async () => {
    const c = createPromptPermissionClassifier(async () => {
      throw new Error("judge unreachable");
    });
    const r = await c.classify(
      buildClassificationInput(makeTool("bash", "execute"), "npm test", "/repo"),
    );
    expect(r).toEqual({ decision: "uncertain" });
  });
});

describe("PermissionEngine.askSeverity", () => {
  it("marks dangerous commands and explicit ask rules as hard", () => {
    const e = new PermissionEngine({ permissionMode: "auto" });
    const bash = makeTool("bash", "execute");
    expect(e.askSeverity(bash, { command: "rm -rf /" })).toBe("hard");

    const asked = new PermissionEngine({
      permissionMode: "auto",
      permissions: { ask: ["bash(npm install *)"] },
    });
    expect(asked.askSeverity(bash, { command: "npm install left-pad" })).toBe("hard");
  });

  it("marks sensitive-path writes as hard", () => {
    const e = new PermissionEngine({ permissionMode: "auto" });
    const w = makeTool("write_file", "write");
    expect(e.askSeverity(w, { path: "/etc/hosts" })).toBe("hard");
  });

  it("marks an ordinary unmatched call as soft", () => {
    const e = new PermissionEngine({ permissionMode: "auto" });
    const bash = makeTool("bash", "execute");
    expect(e.askSeverity(bash, { command: "npm install" })).toBe("soft");
    const w = makeTool("write_file", "write");
    expect(e.askSeverity(w, { path: "src/app.ts" })).toBe("soft");
  });
});

describe("PermissionEngine classifier denial tracking", () => {
  it("defers to the human after the consecutive denial cap", () => {
    const e = new PermissionEngine({
      permissionMode: "auto",
      permissionAuto: { maxConsecutiveDenials: 2, maxTotalDenials: 0 },
    });
    expect(e.classifierShouldDefer()).toBe(false);
    e.recordClassifierVerdict(true);
    expect(e.classifierShouldDefer()).toBe(false);
    e.recordClassifierVerdict(true);
    expect(e.classifierShouldDefer()).toBe(true);
    // A non-denial (allow / uncertain / human override) resets the streak.
    e.recordClassifierVerdict(false);
    expect(e.classifierShouldDefer()).toBe(false);
  });

  it("defers after the total denial cap regardless of the streak", () => {
    const e = new PermissionEngine({
      permissionMode: "auto",
      permissionAuto: { maxConsecutiveDenials: 100, maxTotalDenials: 3 },
    });
    for (let i = 0; i < 3; i++) {
      e.recordClassifierVerdict(true);
      e.recordClassifierVerdict(false); // reset streak each time
    }
    expect(e.classifierDenialState().total).toBe(3);
    expect(e.classifierShouldDefer()).toBe(true);
  });
});

describe("buildClassificationInput evidence", () => {
  it("carries goal and recentActivity, bounded", async () => {
    const seen: Record<string, unknown>[] = [];
    const c = createPromptPermissionClassifier(async (_policy, payload) => {
      seen.push(payload);
      return '{"decision":"allow"}';
    });
    const input = buildClassificationInput(
      makeTool("bash", "execute"),
      "npm test",
      "/repo",
      undefined,
      { goal: "fix the flaky test", recentActivity: "read_file(src/a.ts) → ok" },
    );
    await c.classify(input);
    expect(seen[0]).toMatchObject({
      goal: "fix the flaky test",
      recentActivity: "read_file(src/a.ts) → ok",
    });
  });

  it("omits evidence fields when absent", () => {
    const input = buildClassificationInput(makeTool("bash", "execute"), "ls", "/repo");
    expect(input).not.toHaveProperty("goal");
    expect(input).not.toHaveProperty("recentActivity");
  });

  it("bounds oversized evidence", () => {
    const input = buildClassificationInput(
      makeTool("bash", "execute"),
      "ls",
      "/repo",
      undefined,
      { goal: "x".repeat(5_000), recentActivity: "y".repeat(5_000) },
    );
    expect(input.goal!.length).toBeLessThanOrEqual(1_000);
    expect(input.recentActivity!.length).toBeLessThanOrEqual(2_000);
  });
});

describe("summarizeToolActivityForReview", () => {
  it("renders paired interactions oldest-first, newest last", async () => {
    const { summarizeToolActivityForReview } = await import(
      "@codepilot/permissions/permissionClassifier.js"
    );
    const events = [
      { type: "tool_call", id: "t1", name: "read_file", input: { path: "src/a.ts" } },
      { type: "tool_result", toolCallId: "t1", name: "read_file", content: "…" },
      { type: "tool_call", id: "t2", name: "bash", input: { command: "npm test" } },
      { type: "tool_result", toolCallId: "t2", name: "bash", content: "fail", isError: true },
    ] as never[];
    const summary = summarizeToolActivityForReview(events);
    expect(summary).toBe("read_file(src/a.ts) → ok\nbash(npm test) → error");
  });

  it("skips results whose call is outside the window and caps the count", async () => {
    const { summarizeToolActivityForReview } = await import(
      "@codepilot/permissions/permissionClassifier.js"
    );
    const events = [
      { type: "tool_result", toolCallId: "ghost", name: "bash", content: "x" },
    ] as never[];
    expect(summarizeToolActivityForReview(events)).toBeUndefined();

    const many = [] as never[];
    for (let i = 0; i < 10; i++) {
      many.push(
        { type: "tool_call", id: `t${i}`, name: "bash", input: { command: `c${i}` } } as never,
        { type: "tool_result", toolCallId: `t${i}`, name: "bash", content: "" } as never,
      );
    }
    const summary = summarizeToolActivityForReview(many, 6)!;
    expect(summary.split("\n")).toHaveLength(6);
    expect(summary.split("\n")[5]).toBe("bash(c9) → ok");
  });

  it("collapses whitespace and truncates long primaries", async () => {
    const { summarizeToolActivityForReview } = await import(
      "@codepilot/permissions/permissionClassifier.js"
    );
    const long = "x".repeat(200);
    const events = [
      { type: "tool_call", id: "t1", name: "bash", input: { command: `a\n\n${long}` } },
      { type: "tool_result", toolCallId: "t1", name: "bash", content: "" },
    ] as never[];
    const line = summarizeToolActivityForReview(events)!;
    expect(line).not.toContain("\n\n");
    expect(line.length).toBeLessThan(120);
  });
});

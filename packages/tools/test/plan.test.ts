// Plan tool input validation and update confirmation shaping.

import { describe, expect, it } from "vitest";

import { planTool } from "@codepilot/tools/plan.js";

function ctxFor() {
  return {
    cwd: "/tmp",
    sessionId: "t",
    touchedFiles: new Set<string>(),
    readFiles: new Set<string>(),
  } as never;
}

function update(steps: Array<{ title: string; status: string }>, explanation?: string) {
  return planTool.execute.call(
    planTool,
    {
      action: "update",
      steps,
      ...(explanation ? { explanation } : {}),
    } as never,
    ctxFor(),
  );
}

describe("plan input validation", () => {
  it("accepts several in_progress steps — parallel work must be representable", () => {
    const parsed = planTool.inputSchema.safeParse({
      action: "update",
      steps: [
        { title: "fix alpha", status: "in_progress" },
        { title: "fix beta", status: "in_progress" },
        { title: "fix gamma", status: "pending" },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it("still rejects empty titles", () => {
    const parsed = planTool.inputSchema.safeParse({
      action: "update",
      steps: [{ title: "   ", status: "pending" }],
    });
    expect(parsed.success).toBe(false);
  });

  it("still rejects duplicate titles", () => {
    const parsed = planTool.inputSchema.safeParse({
      action: "update",
      steps: [
        { title: "same", status: "pending" },
        { title: "same", status: "in_progress" },
      ],
    });
    expect(parsed.success).toBe(false);
  });

  it("still requires steps for action=update", () => {
    const parsed = planTool.inputSchema.safeParse({ action: "update" });
    expect(parsed.success).toBe(false);
  });
});

describe("plan update confirmation", () => {
  it("single active step keeps the exact legacy shape", async () => {
    const r = await update([
      { title: "done one", status: "completed" },
      { title: "active one", status: "in_progress" },
      { title: "later", status: "pending" },
    ]);
    expect(r.content).toBe('plan updated: 1/3 completed, 1 in progress, 1 pending — "active one"');
  });

  it("several active steps are all echoed", async () => {
    const r = await update([
      { title: "alpha", status: "in_progress" },
      { title: "beta", status: "in_progress" },
      { title: "gamma", status: "pending" },
    ]);
    expect(r.content).toContain("2 in progress");
    expect(r.content).toContain('"alpha"');
    expect(r.content).toContain('"beta"');
  });

  it("no active step has no dash suffix", async () => {
    const r = await update([
      { title: "a", status: "completed" },
      { title: "b", status: "pending" },
    ]);
    expect(r.content).toBe("plan updated: 1/2 completed, 1 pending");
  });

  it("explanation still appends in parentheses", async () => {
    const r = await update([{ title: "a", status: "in_progress" }], "scope grew");
    expect(r.content).toContain('— "a" (scope grew)');
  });
});

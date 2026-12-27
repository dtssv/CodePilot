// Byte-level cache-prefix proof: varying ONLY volatile inputs (permission
// tier, session notes, plan, delivery roots, collaboration mode) must leave
// `staticPrefix` and `stableContext` byte-identical, with every visible
// difference confined to `volatileSuffix`. This is the property implicit-cache
// providers bill on: a stable prefix re-bills nothing.

import { describe, expect, it } from "vitest";
import { buildSubagentSystemPrompt, buildSystemPrompt, buildVolatileSections, refreshVolatileSystemPrompt } from "@codepilot/system-prompt";
import type { EnvironmentProvider, EnvironmentSnapshot } from "@codepilot/platform/env.js";
import type { SystemPromptContext } from "../src/types.js";

const fakeEnv: EnvironmentProvider = {
  async snapshot(cwd: string): Promise<EnvironmentSnapshot> {
    return {
      os: "linux 6.0.0 x64",
      platform: "linux",
      arch: "x64",
      release: "6.0.0",
      hostname: "ci-runner",
      user: "ci",
      shell: "/bin/bash",
      node: "v20.10.0",
      cwd,
      now: "2025-01-01T00:00:00Z",
      timezone: "UTC",
      git: { inRepo: false },
    };
  },
};

function ctx(overrides: Partial<SystemPromptContext> = {}): SystemPromptContext {
  return {
    cwd: "/work",
    memory: {},
    toolNames: ["bash", "read_file", "edit_file"],
    model: "m",
    provider: "anthropic",
    hostSurface: "cli",
    environmentProvider: fakeEnv,
    contextWindow: 200_000,
    ...overrides,
  } as SystemPromptContext;
}

describe("byte-level prefix stability", () => {
  it("static+stable are byte-identical across volatile input variations", async () => {
    const baseline = await buildSystemPrompt(ctx());
    const variations = await Promise.all([
      buildSystemPrompt(ctx({ permissionMode: "yolo" })),
      buildSystemPrompt(ctx({ permissionMode: "ask" })),
      buildSystemPrompt(ctx({ sessionNotes: "sandbox widened to /tmp after user grant" })),
      buildSystemPrompt(ctx({ plan: [{ text: "ship it", status: "pending" }] as never })),
      buildSystemPrompt(ctx({ deliveryRoots: ["/work", "/tmp/out"] })),
      buildSystemPrompt(ctx({ mode: "plan" })),
      buildSystemPrompt(ctx({ outputStyle: "verbose" as never })),
      buildSystemPrompt(ctx({ sessionId: "other-session", scratchDir: "/tmp/other" })),
    ]);
    for (const out of variations) {
      expect(out.staticPrefix).toBe(baseline.staticPrefix);
      expect(out.stableContext).toBe(baseline.stableContext);
    }
  });

  it("composition attributes exact static, stable, and volatile channel text", async () => {
    const out = await buildSystemPrompt(
      ctx({
        sessionNotes: "sandbox note",
        plan: [{ text: "ship it", status: "pending" }] as never,
      }),
    );
    const composition = out.composition;
    expect(composition).toBeDefined();
    expect(`${composition!.static.map((s) => s.text).join("\n\n")}\n`).toBe(out.staticPrefix);
    expect(composition!.stable.map((s) => s.text).join("\n\n")).toBe(out.stableContext);
    expect(composition!.volatile.map((s) => s.text).join("\n\n")).toBe(out.volatileSuffix);
    expect(composition!.stable.map((s) => s.name)).toEqual(expect.arrayContaining(["environment", "git"]));
    expect(composition!.volatile.map((s) => s.name)).toEqual(expect.arrayContaining(["runtime", "collaboration-modes", "plan", "session_notes"]));
    for (const section of composition!.volatile) {
      expect(section.reason?.trim().length).toBeGreaterThan(0);
    }
  });

  it("volatile-only refresh preserves static/stable attribution while replacing volatile entries", async () => {
    const full = await buildSystemPrompt(ctx({ permissionMode: "auto-edit" }));
    const refreshed = await refreshVolatileSystemPrompt(full, ctx({ permissionMode: "yolo" }));
    expect(refreshed.composition?.static).toEqual(full.composition?.static);
    expect(refreshed.composition?.stable).toEqual(full.composition?.stable);
    expect(refreshed.composition?.volatile.map((s) => s.text).join("\n\n")).toBe(refreshed.volatileSuffix);
    expect(refreshed.composition?.volatile.find((s) => s.name === "runtime")?.text).toContain("permission: yolo");
  });

  it("volatile-only refresh reproduces the same static+stable bytes as a full rebuild", async () => {
    const full = await buildSystemPrompt(ctx({ permissionMode: "auto-edit" }));
    const refreshed = await refreshVolatileSystemPrompt(full, ctx({ permissionMode: "yolo" }));
    expect(refreshed.staticPrefix).toBe(full.staticPrefix);
    expect(refreshed.stableContext).toBe(full.stableContext);
    // …while the volatile tail genuinely reflects the new permission tier.
    expect(refreshed.volatileSuffix).not.toBe(full.volatileSuffix);
  });

  it("every volatile section declares the mutable input that forces it volatile", async () => {
    const sections = await buildVolatileSections(ctx({ plan: [{ text: "x", status: "pending" }] as never }), {
      mode: "parent",
    });
    expect(sections.length).toBeGreaterThan(0);
    for (const section of sections) {
      // A missing or empty reason is exactly the un-audited cache risk this
      // catalog exists to prevent.
      expect(section.reason.trim().length).toBeGreaterThan(0);
      expect(section.text.trim().length).toBeGreaterThan(0);
    }
    const runtime = sections.find((s) => s.text.includes("<runtime>"));
    expect(runtime?.reason).toMatch(/date|today|calendar/i);
    expect(runtime?.text).toContain("today: 2025-01-01");
    expect(runtime?.text).not.toContain("now:");
  });

  it("subagent prompts hold the same byte-level stability across volatile variation", async () => {
    const sub = (overrides: Partial<SystemPromptContext> = {}) =>
      buildSubagentSystemPrompt(
        ctx({
          subagent: true,
          subagentProfile: "explore",
          ...overrides,
        } as never),
      );
    const baseline = await sub();
    const variations = await Promise.all([
      sub({ permissionMode: "yolo" }),
      sub({ sessionNotes: "resumed after crash" }),
      sub({ deliveryRoots: ["/work", "/tmp"] }),
      sub({ mcpInstructions: [{ server: "x", instructions: "use wisely" }] }),
    ]);
    for (const out of variations) {
      expect(out.staticPrefix).toBe(baseline.staticPrefix);
      expect(out.stableContext).toBe(baseline.stableContext);
    }
  });

  it("time-of-day never leaks into static or stable — it rides the volatile tail", async () => {
    const morning: EnvironmentProvider = {
      async snapshot(cwd: string) {
        const snap = await fakeEnv.snapshot(cwd);
        return { ...snap, now: "2025-01-01T08:00:00Z" };
      },
    };
    const evening: EnvironmentProvider = {
      async snapshot(cwd: string) {
        const snap = await fakeEnv.snapshot(cwd);
        return { ...snap, now: "2025-01-01T20:00:00Z" };
      },
    };
    const a = await buildSystemPrompt(ctx({ environmentProvider: morning }));
    const b = await buildSystemPrompt(ctx({ environmentProvider: evening }));
    expect(a.staticPrefix).toBe(b.staticPrefix);
    expect(a.stableContext).toBe(b.stableContext);
  });
});

// Runtime introspection for /mcp /hooks /agents /skills /context: pure
// functions over session state — pinning status derivation, formatting shape,
// truncation, and empty-state guidance.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  describeAgents,
  describeHooks,
  describeMcp,
  describeSkills,
  formatAgents,
  formatContext,
  formatHooks,
  formatMcp,
  formatSkills,
} from "../src/agent/management.js";
import type { McpManager } from "@codepilot/mcp/mcp.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";

function stubMcp(
  over: Partial<{
    tools: Array<{ server: string; name: string; description?: string }>;
    resources: Array<{ server: string; uri: string }>;
    prompts: Array<{ server: string; name: string; description?: string }>;
    errors: Array<{ server: string; message: string }>;
  }>,
): McpManager {
  return {
    listAllTools: () => over.tools ?? [],
    listAllResources: () => over.resources ?? [],
    listAllPrompts: () => over.prompts ?? [],
    startErrors: () => over.errors ?? [],
  } as unknown as McpManager;
}

describe("describeMcp", () => {
  it("null manager yields an empty summary", () => {
    const s = describeMcp(null);
    expect(s).toEqual({
      servers: [],
      errors: [],
      tools: [],
      resources: [],
      prompts: [],
    });
  });

  it("derives per-server status and counts from advertised membership", () => {
    const s = describeMcp(
      stubMcp({
        tools: [
          { server: "alpha", name: "t1" },
          { server: "alpha", name: "t2" },
          { server: "beta", name: "t3" },
        ],
        prompts: [{ server: "alpha", name: "p1" }],
        errors: [{ server: "beta", message: "spawn failed" }],
      }),
    );
    const alpha = s.servers.find((x) => x.name === "alpha")!;
    const beta = s.servers.find((x) => x.name === "beta")!;
    expect(alpha.connected).toBe(true);
    expect(alpha.tools).toBe(2);
    expect(alpha.prompts).toBe(1);
    expect(beta.connected).toBe(false);
    // Errored servers surface even with zero advertised capabilities.
    expect(s.servers.map((x) => x.name)).toContain("beta");
  });
});

describe("formatMcp", () => {
  it("empty state guides configuration", () => {
    expect(formatMcp(describeMcp(null))).toContain("No MCP servers configured");
  });

  it("renders status, errors, and truncates long tool lists", () => {
    const tools = Array.from({ length: 55 }, (_, i) => ({
      server: "s",
      name: `tool${i}`,
      description: "d",
    }));
    const out = formatMcp(
      describeMcp(
        stubMcp({
          tools,
          errors: [{ server: "bad", message: "boom" }],
        }),
      ),
    );
    expect(out).toContain("✓ connected");
    expect(out).toContain("Startup errors:");
    expect(out).toContain("bad: boom");
    expect(out).toContain("… and 5 more");
    expect(out).not.toContain("tool54 — ");
  });
});

describe("describeHooks + formatHooks", () => {
  it("counts only events with entries and renders empty-state guidance", () => {
    const engine = {
      listHooks: (event: string) => (event === "PreToolUse" ? [{ command: "echo hi" }] : []),
    } as unknown as HookEngine;
    const s = describeHooks(engine);
    expect(s.total).toBe(1);
    expect(s.events).toHaveLength(1);
    expect(s.events[0]!.event).toBe("PreToolUse");
    const empty = describeHooks({
      listHooks: () => [],
    } as unknown as HookEngine);
    expect(formatHooks(empty)).toContain("No hooks configured");
  });
});

describe("agents + skills discovery", () => {
  const dir = mkdtempSync(join(tmpdir(), "mgmt-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("empty project yields guidance-formatted empty summaries", async () => {
    const agents = await describeAgents(dir);
    expect(agents.total).toBe(0);
    expect(formatAgents(agents)).toContain("No custom agents");
    // Built-in skills always exist, so even an empty project lists them —
    // the format must attribute sources rather than ever being empty.
    const skills = await describeSkills(dir);
    expect(skills.total).toBeGreaterThan(0);
    expect(formatSkills(skills)).toContain("[builtin]");
  });

  it("discovers project agents sorted by name", async () => {
    mkdirSync(join(dir, ".codepilot", "agents"), { recursive: true });
    writeFileSync(join(dir, ".codepilot", "agents", "zed.md"), "---\nname: zed\ndescription: z agent\n---\nbody");
    writeFileSync(join(dir, ".codepilot", "agents", "ann.md"), "---\nname: ann\ndescription: a agent\n---\nbody");
    const s = await describeAgents(dir);
    expect(s.total).toBe(2);
    expect(s.agents.map((a) => a.name)).toEqual(["ann", "zed"]);
    expect(formatAgents(s)).toContain("zed");
  });
});

describe("formatContext", () => {
  it("renders usage, cost, and compaction state", () => {
    const out = formatContext({
      totalTokens: 50_000,
      window: 200_000,
      usagePercent: 25,
      triggerThreshold: 160_000,
      triggerFraction: 0.8,
      autoCompactEnabled: true,
      byEventType: [{ type: "message", tokens: 40_000, count: 30 }],
      topFileReads: [],
      duplicateReads: [],
    });
    expect(out).toContain("50,000 / 200,000 tokens (25.0%)");
    expect(out).toContain("auto-compact: on");
  });
});

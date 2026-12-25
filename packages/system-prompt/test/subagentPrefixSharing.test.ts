// Sub-agent system prompts reuse the parent's assembled static prefix as
// their verbatim head: a parallel fan-out then rides the provider's cached
// prefix instead of paying a bespoke template per sibling. Divergent content
// (custom identity, role addon) must never land ahead of the shared bytes.
import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "@codepilot/system-prompt/index.js";
import { buildSubagentSystemPrompt } from "@codepilot/system-prompt/subagentPrompt.js";
import { ERROR_CLASSIFY_BOUNDED_PROBES } from "@codepilot/system-prompt/sharedRules.js";

const PARENT_PREFIX =
  "# CodePilot — parent static policy head\n\nShared safety and tooling policy bytes.";

function ctx(overrides: Record<string, unknown> = {}) {
  return {
    cwd: "/tmp",
    memory: {},
    toolNames: ["read_file", "grep", "glob"],
    model: "m",
    provider: "anthropic",
    mode: "agent" as const,
    subagent: true as const,
    subagentProfile: "explore" as const,
    parentStaticPrefix: PARENT_PREFIX,
    ...overrides,
  } as Parameters<typeof buildSubagentSystemPrompt>[0];
}

describe("subagent prefix sharing", () => {
  it("static prefix leads with the parent bytes verbatim", async () => {
    const r = await buildSubagentSystemPrompt(ctx());
    expect(r.staticPrefix.startsWith(PARENT_PREFIX)).toBe(true);
  });

  it("specialist behaviour still present after the shared head", async () => {
    const r = await buildSubagentSystemPrompt(ctx());
    expect(r.staticPrefix).toContain("Explore sub-agent");
    expect(r.staticPrefix.indexOf(PARENT_PREFIX)).toBe(0);
    expect(r.staticPrefix.indexOf("Explore sub-agent")).toBeGreaterThan(PARENT_PREFIX.length);
  });

  it("custom identity never precedes the shared parent bytes", async () => {
    const r = await buildSubagentSystemPrompt(
      ctx({ subagentCustomBody: "You are a compiler-obsessed reviewer." }),
    );
    const parentAt = r.staticPrefix.indexOf(PARENT_PREFIX);
    const customAt = r.staticPrefix.indexOf("compiler-obsessed");
    expect(parentAt).toBe(0);
    expect(customAt).toBeGreaterThan(PARENT_PREFIX.length);
  });

  it("siblings with different custom bodies share the same byte head", async () => {
    const a = await buildSubagentSystemPrompt(ctx({ subagentCustomBody: "Persona A" }));
    const b = await buildSubagentSystemPrompt(ctx({ subagentCustomBody: "Persona B, much longer identity text" }));
    // The shared prefix length is at least the parent's bytes — in practice
    // more (the specialist template is identical too, but custom content sits
    // ahead of it for identity-first framing, so the guarantee stops here).
    expect(a.staticPrefix.startsWith(PARENT_PREFIX)).toBe(true);
    expect(b.staticPrefix.startsWith(PARENT_PREFIX)).toBe(true);
  });

  it("without a parent prefix the specialist template still leads (fallback)", async () => {
    const bare = ctx() as Record<string, unknown>;
    delete bare.parentStaticPrefix;
    const r = await buildSubagentSystemPrompt(bare as Parameters<typeof buildSubagentSystemPrompt>[0]);
    expect(r.staticPrefix.startsWith("# CodePilot — Explore sub-agent")).toBe(true);
  });

  it("leaves out rules the parent prefix already states", async () => {
    const worker = { subagentProfile: "worker", toolNames: ["bash", "edit_file"] };
    const parent = await buildSystemPrompt(
      ctx({ ...worker, subagent: false, parentStaticPrefix: undefined }),
    );
    const r = await buildSubagentSystemPrompt(
      ctx({ ...worker, parentStaticPrefix: parent.staticPrefix }),
    );
    expect(r.staticPrefix.split(ERROR_CLASSIFY_BOUNDED_PROBES)).toHaveLength(2);
    const own = r.staticPrefix.slice(parent.staticPrefix.length);
    expect(own).not.toContain("**Evidence.**");
    expect(own).not.toContain("**Safety.**");
    expect(own).toContain("Blocker `permission`");
    expect(own).toContain("Destructive → Blocker");
  });

  it("retracts parent rules that do not hold for a sub-agent", async () => {
    for (const subagentProfile of ["explore", "plan", "worker"]) {
      const r = await buildSubagentSystemPrompt(ctx({ subagentProfile }));
      const own = r.staticPrefix.slice(PARENT_PREFIX.length);
      expect(own).toContain("nothing more to find through `code_mode`");
      expect(own).toContain("Do not address the user");
    }
  });

  it("a standalone template carries its own evidence and safety rules", async () => {
    for (const subagentProfile of ["explore", "plan", "worker"]) {
      const r = await buildSubagentSystemPrompt(ctx({ subagentProfile, parentStaticPrefix: undefined }));
      expect(r.staticPrefix).toContain("**Evidence.**");
      expect(r.staticPrefix).toContain("**Safety.**");
      expect(r.staticPrefix).not.toContain("written for the main agent");
    }
  });

  it("buildSystemPrompt delegates with parentStaticPrefix intact", async () => {
    const r = await buildSystemPrompt(ctx());
    expect(r.staticPrefix.startsWith(PARENT_PREFIX)).toBe(true);
  });
});

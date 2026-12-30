import { describe, expect, it, vi } from "vitest";
import {
  buildSystemPrompt,
  refreshVolatileSystemPrompt,
  assembleSections,
  assembleSectionsDetailed,
  assertStaticPrefixBudget,
  STATIC_PREFIX_TARGET_TOKENS,
  type StaticSection,
} from "@codepilot/system-prompt";
import type { EnvironmentProvider, EnvironmentSnapshot } from "@codepilot/platform/env.js";
import { taskTool } from "@codepilot/subagent/task.js";

/**
 * Deterministic env provider for tests. The system prompt dynamic suffix
 * depends on host state (cwd, git, time) — without an injected provider
 * the suffix is non-deterministic and would couple tests to the host
 * environment.
 */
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
      git: { inRepo: true, root: "/work", branch: "main" },
    };
  },
};

const baseCtx = {
  cwd: "/work",
  memory: {},
  plan: undefined,
  toolNames: [] as string[],
  extra: undefined,
  model: "m",
  provider: "anthropic",
  environmentProvider: fakeEnv,
};

describe("buildSystemPrompt static prefix", () => {
  it("starts with the CodePilot role header", async () => {
    const out = await buildSystemPrompt(baseCtx);
    expect(out.staticPrefix).toMatch(/^# CodePilot/);
    expect(out.staticPrefix).toMatch(/General-Purpose Agent/);
  });

  it("fixes the root cause and proceeds on reasonable assumptions", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["read_file", "edit_file", "bash"],
    });
    expect(out.staticPrefix).toMatch(/Fix the underlying problem/);
    expect(out.staticPrefix).toMatch(/Make reasonable assumptions and proceed/);
    expect(out.staticPrefix).toMatch(/answer it first/);
    expect(out.staticPrefix).toMatch(/Make changes and verify them/);
    expect(out.staticPrefix).not.toMatch(/Research before you mutate/);
    expect(out.staticPrefix).not.toMatch(/study phase/);
    expect(out.staticPrefix).not.toMatch(/study → implement/);
  });

  it("subagent prompts use dedicated specialist templates, not parent block assembly", async () => {
    const parent = await buildSystemPrompt({ ...baseCtx, mode: "agent" });
    expect(parent.volatileSuffix).toContain("Collaboration Modes");
    expect(parent.volatileSuffix).toMatch(/Use them as needed/);
    expect(parent.staticPrefix).toMatch(/a text-only reply \(no tool calls\) ends the turn/);
    expect(parent.staticPrefix).toMatch(/Fix the underlying problem/);
    expect(parent.staticPrefix).toMatch(/Git Etiquette/);
    expect(parent.staticPrefix).toMatch(/Tone and style/);

    const explore = await buildSystemPrompt({
      ...baseCtx,
      mode: "agent",
      subagent: true,
      subagentProfile: "explore",
    });
    expect(explore.volatileSuffix).not.toContain("Worker turn");
    expect(explore.volatileSuffix).not.toContain("Collaboration Modes");
    expect(explore.volatileSuffix).toMatch(/role: subagent/);
    expect(explore.volatileSuffix).toMatch(/profile: explore/);
    expect(explore.staticPrefix).toMatch(/Explore sub-agent/);
    expect(explore.staticPrefix).toMatch(/READ-ONLY/);
    expect(explore.staticPrefix).toMatch(/Throwaway \*\*read-only\*\* search specialist/);
    expect(explore.staticPrefix).toMatch(/do not force a code-edit framing/i);
    expect(explore.staticPrefix).toMatch(/\*\*Safety\.\*\*/);
    expect(explore.staticPrefix).toMatch(/task footer/);
    expect(explore.staticPrefix).toMatch(/\*\*Conclusion\.\*\*/);
    expect(explore.staticPrefix).not.toMatch(/### Findings/);
    expect(explore.staticPrefix).not.toMatch(/Project-Specific Notes/);
    expect(explore.staticPrefix).not.toMatch(/Unclear asks in a code workspace/);
    expect(explore.staticPrefix).not.toMatch(/# Doing tasks/);
    expect(explore.staticPrefix).not.toMatch(/Git Etiquette/);
    expect(explore.staticPrefix).not.toMatch(/Tone and style/);
    expect(explore.staticPrefix).not.toMatch(/File and Artifact Conventions/);
    expect(explore.staticPrefix).not.toMatch(/## Verification/);
    expect(explore.staticPrefix).not.toMatch(/Research before you mutate/);
    expect(explore.staticPrefix).not.toMatch(/## Sub-Agent Role/);
    expect(explore.staticPrefix.length).toBeLessThan(2200);

    const worker = await buildSystemPrompt({
      ...baseCtx,
      mode: "agent",
      subagent: true,
      subagentProfile: "worker",
      toolNames: ["bash", "edit_file", "read_file"],
    });
    expect(worker.staticPrefix).toMatch(/Worker sub-agent/);
    expect(worker.staticPrefix).toMatch(/Verify/);
    expect(worker.staticPrefix).not.toMatch(/File and Artifact Conventions/);
    expect(worker.staticPrefix).not.toMatch(/## Verification/);
    expect(worker.staticPrefix.length).toBeGreaterThan(explore.staticPrefix.length);
    expect(worker.staticPrefix.length).toBeLessThan(2800);

    const plan = await buildSystemPrompt({
      ...baseCtx,
      mode: "agent",
      subagent: true,
      subagentProfile: "plan",
    });
    expect(plan.staticPrefix).toMatch(/Plan sub-agent/);
    expect(plan.staticPrefix).toMatch(/task footer/);
    expect(plan.staticPrefix).not.toMatch(/### Plan/);
    expect(plan.staticPrefix).not.toMatch(/### Findings/);
  });

  it("keeps task principles in system; API knobs live on the task tool", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["task", "read_file", "grep", "ask_user_question", "read_artifact"],
    });
    // Principles stay in the static prefix…
    expect(out.staticPrefix).toMatch(/Use `task` conclusions/);
    expect(out.staticPrefix).toMatch(/verify the key claims only before a high-risk change/);
    expect(out.staticPrefix).toMatch(/continue_session_id/);
    expect(out.staticPrefix).toMatch(/Ask only when needed/);
    expect(out.staticPrefix).toMatch(/Instruction priority/);
    expect(out.staticPrefix).toMatch(/sandbox \/ permission \/ mode marks/);
    expect(out.staticPrefix).toMatch(/If the user asks for a subagent, use one/);
    expect(out.staticPrefix).toMatch(/\*\*one\*\* objective/);
    expect(out.staticPrefix).toMatch(/Blocker/);
    // …API manuals and internal examples do not.
    expect(out.staticPrefix).not.toMatch(/omit_memory: true/);
    expect(out.staticPrefix).not.toMatch(/subagentMaxThreads/);
    expect(out.staticPrefix).not.toMatch(/cannot grant parent-only/);
    expect(out.staticPrefix).not.toMatch(/ping then telnet/);
    expect(out.staticPrefix).not.toMatch(/do not re-grep to double-check/);
    // API knobs belong on the task tool description (single home).
    expect(taskTool.description).toMatch(/omit_memory: true/);
    expect(taskTool.description).not.toMatch(/subagentMaxThreads/);
    expect(taskTool.description).toMatch(/cannot grant parent-only/);
    expect(taskTool.description).toMatch(/fork_max_tokens/);
  });

  it("each off-wire tool's description carries its own usage rule", async () => {
    // These tools are normally absent from the request, so a rule parked in a
    // tool-gated prompt section would never render when it is needed.
    const { goalTool } = await import("@codepilot/subagent/goalTool.js");
    const { memoryWriteTool } = await import("@codepilot/tools/memoryWrite.js");
    expect(goalTool.description).toMatch(/ordinary refactors, bugfixes and few-step tasks stay on `plan`/);
    expect(memoryWriteTool.description).toMatch(/only.*explicitly asked/i);
    expect(memoryWriteTool.description).toContain("lasting conventions");
    for (const tool of [goalTool, memoryWriteTool]) {
      expect(tool.description).not.toMatch(/system \w+( \w+)* section/i);
    }
  });

  it("keeps tool descriptions self-contained and free of retired prompt concepts", async () => {
    const [{ planTool }, { writeFileTool }, { readFileTool }, { globTool }, { bashTool }, { askUserQuestionTool }, { createSkillTool }] =
      await Promise.all([
        import("@codepilot/tools/plan.js"),
        import("@codepilot/tools/writeFile.js"),
        import("@codepilot/tools/readFile.js"),
        import("@codepilot/tools/glob.js"),
        import("@codepilot/tools/bash.js"),
        import("@codepilot/tools/askUser.js"),
        import("@codepilot/tools/skill.js"),
      ]);
    const descriptions = [
      planTool.description,
      writeFileTool.description,
      readFileTool.description,
      globTool.description,
      bashTool.description,
      askUserQuestionTool.description,
      createSkillTool().tool.description,
    ];
    for (const description of descriptions) {
      expect(description).not.toMatch(/system \w+( \w+)* section/i);
      expect(description).not.toMatch(/Safety\/Evidence|Evidence\/Git/);
    }
    expect(writeFileTool.description).not.toMatch(/out-of-workspace paths/);
    expect(createSkillTool().tool.description).not.toMatch(/Evidence/);
  });

  it("points at off-wire tools only when code_mode can reach them", async () => {
    const withCodeMode = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["bash", "code_mode"],
    });
    expect(withCodeMode.staticPrefix).toMatch(/More tools exist than are listed/);
    expect(withCodeMode.staticPrefix).toMatch(/tools\.search\(\)` with no query to list every deferred tool/);
    expect(withCodeMode.staticPrefix).toContain("tools.describe(name)");
    expect(withCodeMode.staticPrefix).toMatch(/skills, web, media generation, artifacts/);
    const without = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["bash", "web_search"],
    });
    expect(without.staticPrefix).not.toMatch(/More tools exist than are listed/);
  });

  it("keeps honesty concise without the old mandatory-research rules", async () => {
    const out = await buildSystemPrompt(baseCtx);
    expect(out.staticPrefix).toMatch(/Evidence and Honesty/);
    expect(out.staticPrefix).toMatch(/Don't guess/);
    expect(out.staticPrefix).toMatch(/Stop researching once the evidence supports an answer or action/);
    expect(out.staticPrefix).not.toMatch(/non-negotiable/);
    expect(out.staticPrefix).not.toMatch(/Evidence before synthesis/);
    expect(out.staticPrefix).not.toMatch(/Code beats comments/);
    expect(out.staticPrefix).not.toMatch(/prefer "unverified" over guessing/);
  });

  it("splits existing vs new work conventions without dropping code-file guidance", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["read_file", "edit_file"],
    });
    expect(out.staticPrefix).toMatch(/File and Artifact Conventions/);
    expect(out.staticPrefix).toMatch(/Match the existing context/);
    expect(out.staticPrefix).toMatch(/New work:/);
    expect(out.staticPrefix).toMatch(/smallest concrete deliverable/);
    expect(out.staticPrefix).toMatch(/something real to check/);
    expect(out.staticPrefix).toMatch(/Code files:/);
    expect(out.staticPrefix).toMatch(/unused exports/);
    const readOnly = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["read_file", "grep"],
    });
    expect(readOnly.staticPrefix).not.toContain("File and Artifact Conventions");
  });

  it("keeps planning principles in the static prefix; field detail on plan", async () => {
    const out = await buildSystemPrompt({ ...baseCtx, toolNames: ["plan"] });
    expect(out.staticPrefix).toMatch(/Plan when ≥3 mutate\/verify\/decision/);
    expect(out.staticPrefix).toMatch(/reads do not count/);
    expect(out.staticPrefix).toMatch(/plan-only turn/);
    expect(out.staticPrefix).not.toMatch(/Layers \(do not double-track\)/);
    expect(out.staticPrefix).not.toMatch(/teach by contrast/);
    expect(out.staticPrefix).not.toMatch(/research\/study/);
    expect(out.staticPrefix).not.toMatch(/easiest ~25%/);
    const { planTool } = await import("@codepilot/tools/plan.js");
    expect(planTool.description).toMatch(/non-file outcome/);
    expect(planTool.description).toMatch(/`goal`/);
    // The call shape and `done` semantics have one home: the tool description.
    expect(planTool.description).toMatch(/`action` is required/);
    expect(planTool.description).toMatch(/`done` is ONLY for plan mode/);
    expect(out.staticPrefix).not.toMatch(/`done`/);
  });

  it("guides concise command output while keeping the real exit status", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["read_file", "edit_file", "bash", "read_artifact"],
    });
    expect(out.staticPrefix).toMatch(/Keep output small/);
    expect(out.staticPrefix).toMatch(/last few dozen lines \(keep the true exit status\)/);
    const readOnly = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["read_file", "grep"],
    });
    expect(readOnly.staticPrefix).not.toMatch(/run noisy commands/);
    const { bashTool } = await import("@codepilot/tools/bash.js");
    expect(bashTool.description).toMatch(/Keep noisy output small/);
    expect(bashTool.description).toMatch(/preserve the true exit status/);
  });

  it("gates testing guidance on mutating tools", async () => {
    const readOnly = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["read_file", "grep", "glob"],
    });
    expect(readOnly.staticPrefix).not.toContain("## Verification");
    const withMutators = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["read_file", "edit_file", "bash"],
    });
    expect(withMutators.staticPrefix).toContain("## Verification");
    expect(withMutators.staticPrefix).toMatch(/tests, build, lint, run commands/);
    expect(withMutators.staticPrefix).toMatch(/Check the outcome, not just the representation/);
    expect(withMutators.staticPrefix).toMatch(/Verify at milestones/);
    expect(withMutators.staticPrefix).toMatch(/Done when:/);
    expect(withMutators.staticPrefix).not.toMatch(/No automated behaviour tests/);
  });

  it("contains every always-on section heading (tool-independent)", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["read_file", "edit_file", "bash"],
    });
    for (const heading of [
      "CodePilot — General-Purpose Agent",
      "# System",
      "# Doing tasks",
      "Tool-Use Policy",
      "File and Artifact Conventions",
      "## Verification",
      "Git Etiquette",
      "# Tone and style",
      "Safety and Security",
      "Done when:",
    ]) {
      expect(out.staticPrefix).toContain(heading);
    }
    expect(out.staticPrefix).not.toContain("# Output efficiency");
    expect(out.staticPrefix).not.toContain("Tool Reference");
    // Collaboration Modes is session-variant: it rides the volatile tail so a
    // mode switch does not bust the cached prefix.
    expect(out.staticPrefix).not.toContain("Collaboration Modes");
    expect(out.volatileSuffix).toContain("Collaboration Modes");
  });

  it("renders the capability-gated sections only when their tool is exposed", async () => {
    // Empty toolset: planning / MCP guidance is absent (teaching a
    // tool the session cannot call is pure waste — philosophy A).
    const bare = await buildSystemPrompt(baseCtx);
    expect(bare.staticPrefix).not.toContain("Planning and Task State");
    expect(bare.staticPrefix).not.toContain("External Context (MCP)");
    // Expose the tools: the matching sections appear.
    const full = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["plan", "mcp__github__search"],
    });
    expect(full.staticPrefix).toContain("Planning and Task State");
    expect(full.staticPrefix).toContain("External Context (MCP)");
  });

  it("does not duplicate the tool-name list in the static prefix (names live in the tools array)", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["read_file", "bash"],
    });
    expect(out.staticPrefix).not.toMatch(/Available tools: `read_file`/);
  });

  it("advertises discovered skills in the volatile tail so a catalog reload cannot rewrite the cache prefix", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      skills: [
        {
          name: "commit",
          description: "write a commit message",
          source: "project",
          path: "/x/SKILL.md",
          body: "do the thing",
          when: undefined,
          tools: undefined,
        } as never,
      ],
    });
    expect(out.staticPrefix).not.toContain("<skills>");
    expect(out.stableContext).not.toContain("<skills>");
    expect(out.volatileSuffix).toContain("<skills>");
    expect(out.volatileSuffix).toContain("`commit`");
    expect(out.volatileSuffix).toMatch(/skill` tool/);
    expect(out.volatileSuffix).toContain('tools.call("skill"');
    const empty = await buildSystemPrompt({ ...baseCtx, skills: [] });
    expect(empty.volatileSuffix ?? "").not.toContain("<skills>");
  });

  it("renders without a tool-name list even when no tools are exposed", async () => {
    const out = await buildSystemPrompt({ ...baseCtx, toolNames: [] });
    expect(out.staticPrefix).toContain("# Using your tools");
    expect(out.staticPrefix).not.toMatch(/Available tools:/);
  });

  it("appends a project-specific notes block when extra is given", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      extra: "Always run `pnpm test` before finishing.",
    });
    expect(out.staticPrefix).toMatch(/Project-Specific Notes/);
    expect(out.staticPrefix).toContain("Always run `pnpm test` before finishing.");
  });

  it("omits the project-specific notes block when extra is empty/undefined", async () => {
    const out = await buildSystemPrompt({ ...baseCtx, extra: undefined });
    expect(out.staticPrefix).not.toMatch(/Project-Specific Notes/);
  });

  it("puts sessionNotes in the volatile tail, not the cached prefix", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      sessionNotes: "Sandbox: mode=seatbelt, network=blocked.",
    });
    expect(out.volatileSuffix).toContain("<session_notes>");
    expect(out.volatileSuffix).toContain("Sandbox: mode=seatbelt");
    expect(out.staticPrefix).not.toContain("Sandbox: mode=seatbelt");
    expect(out.stableContext).not.toContain("Sandbox: mode=seatbelt");
  });

  it("puts shell facts in the cached tier, only when bash is exposed", async () => {
    const shellEnvironment = "bash runs in Linux /bin/sh inside WSL2";
    const out = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["bash"],
      shellEnvironment,
    });
    expect(out.stableContext).toContain("<shell_environment>");
    expect(out.stableContext).toContain(shellEnvironment);
    expect(out.volatileSuffix).not.toContain("<shell_environment>");
    // The login shell is not the one behind `bash` here, so it is not named.
    expect(out.stableContext).not.toMatch(/^shell: /m);

    const noBash = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["read_file"],
      shellEnvironment,
    });
    expect(noBash.stableContext).not.toContain("<shell_environment>");
    expect(noBash.stableContext).toMatch(/^shell: /m);
  });

  it("tells a bash-capable worker which shell it is driving", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      subagent: true,
      subagentProfile: "worker",
      toolNames: ["bash"],
      shellEnvironment: "bash runs in Linux /bin/sh inside WSL2",
    });
    expect(out.stableContext).toContain("<shell_environment>");
  });

  it("names the host surface only when it is not the default", async () => {
    const cli = await buildSystemPrompt({ ...baseCtx, hostSurface: "cli" });
    expect(cli.stableContext).not.toContain("host_surface");
    const vscode = await buildSystemPrompt({
      ...baseCtx,
      hostSurface: "vscode",
    });
    expect(vscode.stableContext).toContain("host_surface: vscode");
  });

  it("surfaces live permissionMode in <runtime>", async () => {
    const ask = await buildSystemPrompt(baseCtx);
    expect(ask.volatileSuffix).toMatch(/permission: ask/);
    const yolo = await buildSystemPrompt({
      ...baseCtx,
      permissionMode: "yolo",
    });
    expect(yolo.volatileSuffix).toMatch(/permission: yolo/);
    expect(yolo.stableContext).not.toMatch(/permission: yolo/);
  });

  it("surfaces delivery_roots in <runtime>, not the cached stableContext", async () => {
    const base = await buildSystemPrompt(baseCtx);
    expect(base.volatileSuffix).toMatch(/delivery_roots: \/work/);
    expect(base.stableContext).not.toMatch(/delivery_roots:/);
    expect(base.staticPrefix).not.toMatch(/delivery_roots:/);

    const granted = await buildSystemPrompt({
      ...baseCtx,
      deliveryRoots: ["/work", "/tmp/out"],
    });
    expect(granted.volatileSuffix).toMatch(/delivery_roots: \/work, \/tmp\/out/);
    expect(granted.stableContext).not.toMatch(/delivery_roots:/);
    // Mid-session delivery grant must leave the cached prefix byte-identical.
    expect(granted.staticPrefix).toBe(base.staticPrefix);
    expect(granted.stableContext).toBe(base.stableContext);
    expect(granted.volatileSuffix).not.toBe(base.volatileSuffix);
  });

  it("changing permissionMode leaves the cached prefix byte-identical", async () => {
    const ask = await buildSystemPrompt({ ...baseCtx, permissionMode: "ask" });
    const yolo = await buildSystemPrompt({
      ...baseCtx,
      permissionMode: "yolo",
    });
    expect(yolo.staticPrefix).toBe(ask.staticPrefix);
    expect(yolo.stableContext).toBe(ask.stableContext);
    expect(yolo.volatileSuffix).not.toBe(ask.volatileSuffix);
  });

  it("the static prefix does NOT include any time/cwd/git memory strings (cache-friendly)", async () => {
    const out = await buildSystemPrompt(baseCtx);
    expect(out.staticPrefix).not.toContain("<environment>");
    expect(out.staticPrefix).not.toContain("<git>");
    expect(out.staticPrefix).not.toContain("<memory>");
    expect(out.staticPrefix).not.toContain("<plan>");
    expect(out.staticPrefix).not.toContain("<tools>");
  });

  it("rough token count of the static prefix is between 1000 and 12000 tokens", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["bash", "edit_file"],
    });
    const est = Math.ceil(out.staticPrefix.length / 4);
    // Loose bounds: the target is ~4500 tokens; we leave a wide
    // range so the test does not become brittle if a section is later
    // reworded.
    expect(est).toBeGreaterThan(1000);
    expect(est).toBeLessThan(12000);
  });
});

describe("buildSystemPrompt mode paragraphs", () => {
  it("chat mode adds the read-only guidance", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      mode: "chat",
      toolNames: ["read_file"],
    });
    expect(out.volatileSuffix).toMatch(/Mode: `chat`/);
    expect(out.volatileSuffix).toMatch(/read-only/);
    expect(out.volatileSuffix).toMatch(/Do not change the codebase/);
    // Tool list reflects filtered tools.
    expect(out.staticPrefix).toContain("`read_file`");
  });

  it("plan mode adds the planning guidance", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      mode: "plan",
      toolNames: ["read_file", "plan"],
    });
    expect(out.volatileSuffix).toMatch(/Mode: `plan`/);
    expect(out.volatileSuffix).toMatch(/`plan`/);
    expect(out.volatileSuffix).toMatch(/read-only exploration/);
  });

  it("agent mode adds the normal-tools guidance", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      mode: "agent",
      toolNames: ["bash"],
    });
    expect(out.volatileSuffix).toMatch(/Mode: `agent`/);
    expect(out.volatileSuffix).toMatch(/Normal tools are available/);
  });

  it("defaults to agent when omitted", async () => {
    const out = await buildSystemPrompt(baseCtx);
    expect(out.volatileSuffix).toMatch(/Mode: `agent`/);
  });

  it("the mode paragraph rides the volatile tail, not the cached prefix", async () => {
    // Switching mode must NOT change the cached byte prefix: the active mode's
    // guidance lives in the volatile suffix, outside staticPrefix/stableContext.
    const out = await buildSystemPrompt({ ...baseCtx, mode: "plan" });
    expect(out.volatileSuffix).toMatch(/Mode: `plan`/);
    expect(out.staticPrefix).not.toMatch(/Mode: `plan`/);
    expect(out.stableContext).not.toMatch(/Mode: `plan`/);
  });

  it("changing mode leaves the cached prefix byte-identical", async () => {
    const chat = await buildSystemPrompt({
      ...baseCtx,
      mode: "chat",
      toolNames: ["read_file"],
    });
    const agent = await buildSystemPrompt({
      ...baseCtx,
      mode: "agent",
      toolNames: ["read_file"],
    });
    // Same tool set, different mode → staticPrefix + stableContext unchanged.
    expect(agent.staticPrefix).toBe(chat.staticPrefix);
    expect(agent.stableContext).toBe(chat.stableContext);
    // The volatile tail differs (it carries the active mode).
    expect(agent.volatileSuffix).not.toBe(chat.volatileSuffix);
  });
});

describe("buildSystemPrompt dynamic suffix", () => {
  it("contains an <environment> block with key fields", async () => {
    const out = await buildSystemPrompt(baseCtx);
    expect(out.dynamicSuffix).toContain("<environment>");
    expect(out.dynamicSuffix).toContain("os: linux 6.0.0 x64");
    expect(out.dynamicSuffix).toContain("cwd: /work");
    expect(out.dynamicSuffix).not.toContain("scratch_dir:");
    expect(out.volatileSuffix).toContain("scratch_dir:");
    expect(out.dynamicSuffix).toContain("project_state_dir:");
    expect(out.volatileSuffix).toContain("today: 2025-01-01");
    expect(out.volatileSuffix).not.toContain("now:");
    expect(out.dynamicSuffix).toContain("</environment>");
  });

  it("advertises scratch and project state when provided", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      scratchDir: "/home/u/.codepilot/projects/abc/scratch/s1",
      projectStateDir: "/home/u/.codepilot/projects/abc",
    });
    expect(out.volatileSuffix).toContain("scratch_dir: /home/u/.codepilot/projects/abc/scratch/s1");
    expect(out.dynamicSuffix).toContain("project_state_dir: /home/u/.codepilot/projects/abc");
    expect(out.staticPrefix).toContain("scratch_dir");
  });

  it("contains a <git> block reflecting the env provider", async () => {
    const inRepo: EnvironmentProvider = {
      async snapshot(cwd) {
        return {
          os: "x",
          hostname: "h",
          user: "u",
          shell: "/bin/sh",
          node: "v0",
          cwd,
          now: "t",
          timezone: "UTC",
          git: {
            inRepo: true,
            root: "/work",
            branch: "main",
            lastCommit: "abc1234",
            lastCommitSha: "abc1234",
          },
        };
      },
    };
    const out = await buildSystemPrompt({
      ...baseCtx,
      environmentProvider: inRepo,
    });
    expect(out.dynamicSuffix).toContain("<git>");
    expect(out.dynamicSuffix).toContain("in_repo: true");
    expect(out.dynamicSuffix).toContain("branch: main");
    // last_commit is omitted from the stable <git> block (churns on every
    // commit and would bust the prompt cache); agents fetch tip on demand.
    expect(out.dynamicSuffix).not.toContain("last_commit:");
    expect(out.dynamicSuffix).toContain("</git>");
    // Dirty working-tree is not injected; only identity lives in <git>.
    expect(out.volatileSuffix).not.toContain("working_tree:");
    expect(out.dynamicSuffix).not.toContain("working_tree:");
  });

  it("falls back to a not-a-git message and omits git etiquette outside a repo", async () => {
    const notRepo: EnvironmentProvider = {
      async snapshot(cwd) {
        const base = await fakeEnv.snapshot(cwd);
        return { ...base, git: { inRepo: false } };
      },
    };
    const out = await buildSystemPrompt({ ...baseCtx, environmentProvider: notRepo });
    expect(out.dynamicSuffix).toContain("not a git working tree");
    expect(out.staticPrefix).not.toContain("Git Etiquette");
  });

  it("injects a progressive stub and advertises project/user memory paths (not full text)", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      memory: {
        project: "## Section A\nproject-body-text",
        user: "## Pref\nuser-body-text",
        progressive: "dir: `/mem`\ntopics: 3 · index_bullets: 12",
      },
    });
    expect(out.dynamicSuffix).toContain("<memory>");
    expect(out.dynamicSuffix).toContain("### Progressive memory");
    expect(out.dynamicSuffix).toContain("dir: `/mem`");
    // Lean env: hostname / user / node are not injected.
    expect(out.dynamicSuffix).not.toMatch(/^hostname:/m);
    expect(out.dynamicSuffix).not.toMatch(/^user:/m);
    expect(out.dynamicSuffix).not.toMatch(/^node:/m);
    // Project/user memory are advertised by path + headings, not pasted in full.
    expect(out.dynamicSuffix).toContain("Project memory available");
    expect(out.dynamicSuffix).toContain("User memory available");
    expect(out.dynamicSuffix).toContain("## Section A");
    expect(out.dynamicSuffix).not.toContain("project-body-text");
    expect(out.dynamicSuffix).not.toContain("user-body-text");
    expect(out.dynamicSuffix).toContain("</memory>");
  });

  it("injects workspace instruction files verbatim, ranked in the priority ladder", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      memory: {
        instructions: "<!-- from /repo/AGENTS.md -->\n## Rules\n- Run `pnpm test` before done.",
        project: "## Section A\nproject-body-text",
      },
    });
    expect(out.dynamicSuffix).toContain("<project_instructions>");
    expect(out.dynamicSuffix).toContain("- Run `pnpm test` before done.");
    expect(out.dynamicSuffix).not.toContain("project-body-text");
    expect(out.staticPrefix).toMatch(/3\. \*\*`<project_instructions>`\*\*/);
  });

  it("frames memory headings as a table of contents, not instructions", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      memory: {
        project: "## Use headless Chrome for screenshots\nbody",
        user: "## Some preference\nbody",
        progressive: "dir: `/mem`\ntopics: 1",
      },
    });
    // The heading is still advertised (so the model can read_file it)…
    expect(out.dynamicSuffix).toContain("## Use headless Chrome for screenshots");
    // …but framed as a catalog of past notes, not a to-do list / instruction.
    expect(out.dynamicSuffix).toContain("table of contents");
    expect(out.dynamicSuffix).toContain("not actions to take");
    expect(out.dynamicSuffix).toContain("does not mean use it now");
    // Progressive stub carries the same "reference, not instruction" framing.
    expect(out.dynamicSuffix).toContain("not instructions for this task");
  });

  it("does not inject project/user memory bodies into the per-turn suffix", async () => {
    const body = "secret-long-note ".repeat(100);
    const out = await buildSystemPrompt({
      ...baseCtx,
      memory: { user: `## Heading\n${body}` },
    });
    expect(out.dynamicSuffix).toContain("User memory available");
    expect(out.dynamicSuffix).toContain("read_file");
    // The body must never be injected verbatim.
    expect(out.dynamicSuffix).not.toContain(body.trim());
  });

  it("does not inject dirty working-tree paths into the prompt", async () => {
    const provider: EnvironmentProvider = {
      async snapshot(cwd) {
        return {
          os: "x",
          hostname: "h",
          user: "u",
          shell: "/bin/sh",
          node: "v0",
          cwd,
          now: "t",
          timezone: "UTC",
          git: {
            inRepo: true,
            root: "/w",
            branch: "main",
            lastCommitSha: "abc",
            lastCommit: "wip",
          },
        };
      },
    };
    const out = await buildSystemPrompt({
      ...baseCtx,
      environmentProvider: provider,
    });
    expect(out.dynamicSuffix).toContain("in_repo: true");
    expect(out.volatileSuffix).not.toContain("now:");
    expect(out.volatileSuffix).not.toContain("working_tree:");
    expect(out.full).not.toMatch(/run `git status`/);
  });

  it("does not inject a project_tree block in the per-turn suffix", async () => {
    const provider: EnvironmentProvider = {
      async snapshot(cwd) {
        return {
          os: "x",
          hostname: "h",
          user: "u",
          shell: "/bin/sh",
          node: "v0",
          cwd,
          now: "t",
          timezone: "UTC",
          git: { inRepo: false },
        };
      },
    };
    const out = await buildSystemPrompt({
      ...baseCtx,
      environmentProvider: provider,
    });
    expect(out.dynamicSuffix).not.toContain("<project_tree>");
  });

  it("omits the memory block when there is nothing to advertise", async () => {
    const out = await buildSystemPrompt(baseCtx);
    expect(out.dynamicSuffix).not.toContain("<memory>");
    expect(out.dynamicSuffix).not.toContain("no memory files yet");
  });

  it("uses open-set safety wording (examples, not an exhaustive path list)", async () => {
    const out = await buildSystemPrompt(baseCtx);
    expect(out.staticPrefix).toContain("similar paths");
    expect(out.staticPrefix).toContain("non-exhaustive");
    expect(out.staticPrefix).toMatch(/Content rule/);
    expect(out.staticPrefix).toMatch(/similar high-risk/);
    expect(out.staticPrefix).not.toContain("`/etc/shadow`");
  });

  it("does not inject a redundant platform field alongside os", async () => {
    const out = await buildSystemPrompt(baseCtx);
    expect(out.stableContext).toMatch(/^os:/m);
    expect(out.stableContext).not.toMatch(/^platform:/m);
  });

  it("contains a <plan> block that mirrors the input plan with status markers", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      plan: [
        { id: "a", title: "first", status: "completed" },
        { id: "b", title: "second", status: "in_progress" },
        { id: "c", title: "third", status: "pending" },
      ],
    });
    expect(out.volatileSuffix).toContain("<plan>");
    expect(out.volatileSuffix).toContain("[x] a — first (completed)");
    expect(out.volatileSuffix).toContain("[~] b — second (in_progress)");
    expect(out.volatileSuffix).toContain("[ ] c — third (pending)");
    expect(out.volatileSuffix).not.toContain("[!]");
    expect(out.volatileSuffix).toContain("</plan>");
  });

  it("omits the plan block entirely when no plan exists", async () => {
    const out = await buildSystemPrompt({ ...baseCtx, plan: undefined });
    expect(out.volatileSuffix).not.toContain("<plan>");
    expect(out.volatileSuffix).not.toContain("plan_update");
    expect(out.volatileSuffix).toContain("today:");
  });

  it("keeps the stable context byte-identical when only volatile state changes", async () => {
    // Two snapshots differing ONLY in clock and plan — the stable context must
    // stay byte-for-byte identical so the cached system block never busts.
    const mk = (now: string, plan: typeof baseCtx.plan) => ({
      ...baseCtx,
      plan,
      environmentProvider: {
        async snapshot(cwd: string) {
          return {
            os: "x",
            hostname: "h",
            user: "u",
            shell: "/bin/sh",
            node: "v0",
            cwd,
            now,
            timezone: "UTC",
            git: {
              inRepo: true,
              root: "/w",
              branch: "main",
              lastCommitSha: "abc",
              lastCommit: "wip",
            },
          };
        },
      } as EnvironmentProvider,
    });
    const a = await buildSystemPrompt(mk("2026-01-01T00:00:00Z", []));
    const b = await buildSystemPrompt(mk("2026-06-30T23:59:59Z", [{ id: "s", title: "work", status: "in_progress" }]));
    expect(a.staticPrefix).toBe(b.staticPrefix);
    expect(a.stableContext).toBe(b.stableContext); // ← the invariant
    // And the volatile tiers DO differ (sanity: we didn't accidentally freeze them).
    expect(a.volatileSuffix).not.toBe(b.volatileSuffix);
    expect(a.volatileSuffix).toContain("today: 2026-01-01");
    expect(b.volatileSuffix).toContain("today: 2026-06-30");
    expect(a.volatileSuffix).not.toContain("now:");
    expect(b.volatileSuffix).toContain("work");
  });

  it("refreshVolatileSystemPrompt freezes stable even when git branch drifts", async () => {
    // Session end-of-turn / permission rebuilds must not re-snapshot git into
    // stableContext. Volatile refresh reuses the prior bytes even when the
    // live env reports a different branch.
    const envOn = (branch: string, now: string): EnvironmentProvider => ({
      async snapshot(cwd: string) {
        return {
          os: "x",
          hostname: "h",
          user: "u",
          shell: "/bin/sh",
          node: "v0",
          cwd,
          now,
          timezone: "UTC",
          git: {
            inRepo: true,
            root: "/w",
            branch,
            lastCommitSha: "abc",
            lastCommit: "wip",
          },
        };
      },
    });
    const first = await buildSystemPrompt({
      ...baseCtx,
      environmentProvider: envOn("main", "2026-01-01T00:00:00Z"),
    });
    expect(first.stableContext).toContain("branch: main");

    const refreshed = await refreshVolatileSystemPrompt(
      { staticPrefix: first.staticPrefix, stableContext: first.stableContext },
      {
        ...baseCtx,
        permissionMode: "yolo",
        deliveryRoots: ["/work", "/tmp/out"],
        plan: [{ id: "s", title: "next", status: "pending" }],
        environmentProvider: envOn("feature/x", "2026-01-01T00:00:05Z"),
      },
    );
    expect(refreshed.staticPrefix).toBe(first.staticPrefix);
    expect(refreshed.stableContext).toBe(first.stableContext);
    expect(refreshed.stableContext).toContain("branch: main");
    expect(refreshed.stableContext).not.toContain("feature/x");
    expect(refreshed.volatileSuffix).toMatch(/permission: yolo/);
    expect(refreshed.volatileSuffix).toMatch(/delivery_roots: \/work, \/tmp\/out/);
    expect(refreshed.volatileSuffix).toContain("next");
    expect(refreshed.volatileSuffix).toContain("today: 2026-01-01");
  });

  it("does not duplicate a tool list in the suffix (names live in the tools array)", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["bash", "edit_file"],
    });
    // Tools are described through each tool's own description plus the
    // provider `tools` array instead of duplicated prompt blocks.
    expect(out.dynamicSuffix).not.toContain("<tools>");
    expect(out.staticPrefix).not.toMatch(/Available tools:/);
  });
});

// Contract tests: assert behaviour, not wording. These guard the invariants
// the section registry must preserve — tool/prompt consistency,
// required-section presence, on top of the cache-stability and
// token-budget contracts already covered above.
describe("buildSystemPrompt contracts", () => {
  // Tools whose usage policy the static prefix hard-codes. Each must be in
  // the exposed tool set whenever the prompt instructs the model to use it.
  const TOOL_POLICY_MENTIONS = ["read_file", "edit_file", "write_file", "grep", "glob", "bash", "task", "read_artifact", "read_image", "web_fetch"];

  it("required sections are present under every mode", async () => {
    for (const mode of ["chat", "plan", "agent"] as const) {
      const out = await buildSystemPrompt({
        ...baseCtx,
        mode,
        toolNames: ["read_file"],
      });
      expect(out.staticPrefix, `identity missing in ${mode}`).toContain("CodePilot — General-Purpose Agent");
      expect(out.staticPrefix, `evidence/honesty missing in ${mode}`).toContain("Evidence and Honesty");
      expect(out.staticPrefix, `safety missing in ${mode}`).toContain("Safety and Security");
    }
  });

  // Extract the "## 2. Tool-Use Policy" block — the section whose backticked
  // tool mentions are instructions to USE a tool (unlike mode guidance,
  // which names tools to say they are absent). The tool-consistency contract
  // applies to this block.
  function toolUsePolicyBlock(staticPrefix: string): string {
    const start = staticPrefix.indexOf("## Tool-Use Policy");
    expect(start, "Tool-Use Policy heading not found").toBeGreaterThanOrEqual(0);
    const after = staticPrefix.indexOf("\n## ", start + 1);
    return staticPrefix.slice(start, after === -1 ? undefined : after);
  }

  it("tool-consistency: the Tool-Use Policy must not instruct using a tool that is not exposed", async () => {
    // chat mode exposes only read-only tools. The policy must drop any bullet
    // that instructs using a write/execute/delegate tool the mode did not expose.
    const exposed = ["read_file", "glob", "grep", "ls", "read_artifact", "web_fetch", "web_search", "bash_output"];
    const out = await buildSystemPrompt({
      ...baseCtx,
      mode: "chat",
      toolNames: exposed,
    });
    const block = toolUsePolicyBlock(out.staticPrefix);
    const offenders = TOOL_POLICY_MENTIONS.filter((tool) => !exposed.includes(tool) && block.includes(`\`${tool}\``));
    expect(offenders, `Tool-Use Policy references unexposed tools in chat mode: ${offenders.join(", ")}`).toEqual([]);
  });

  it("tool-consistency: full agent toolset keeps the tool-bound bullets", async () => {
    const exposed = ["read_file", "edit_file", "write_file", "bash", "task", "read_artifact", "grep", "glob"];
    const out = await buildSystemPrompt({
      ...baseCtx,
      mode: "agent",
      toolNames: exposed,
    });
    const block = toolUsePolicyBlock(out.staticPrefix);
    // The task-delegation bullet is tool-bound and should be present when its
    // tool is exposed. (Single-tool mechanics like "prefer edit_file over
    // write_file" live in each tool's description, not the cross-tool policy.)
    expect(block).toContain("`task`");
    // Failure handling has one home, shared by every tool.
    expect(out.staticPrefix.match(/never re-run with tweaked args/g)).toHaveLength(1);
  });

  // Consolidated red lines + decidable conditions:
  // negative rules are collected into a `Never:` line per section, and vague
  // qualifiers are replaced by decidable conditions.
  it("red lines: conventions, verification and git sections carry a consolidated Never: line", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["read_file", "edit_file", "bash"],
    });
    const neverLines = out.staticPrefix.match(/^Never: /gm) ?? [];
    expect(neverLines.length, "expected consolidated Never: lines").toBeGreaterThanOrEqual(2);
  });

  it("decidable conditions: planning uses ≥3-steps, not the vague 'non-trivial task'", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["read_file", "plan"],
    });
    expect(out.staticPrefix).toContain("≥3 mutate/verify/decision steps");
    // The planning rule uses the decidable ≥3-steps condition.
    const planStart = out.staticPrefix.indexOf("## Planning and Task State");
    expect(planStart, "Planning section not found").toBeGreaterThanOrEqual(0);
    const planEnd = out.staticPrefix.indexOf("\n## ", planStart + 1);
    const planBlock = out.staticPrefix.slice(planStart, planEnd);
    expect(planBlock).not.toMatch(/non-trivial task/);
    expect(planBlock).toMatch(/Serialise multi-issue/);
    expect(planBlock).toMatch(/Exactly one `in_progress`/);
  });

  // Re-read-when-gone / unread-after-compaction lives once in Tool-Use Policy.
  it("dedup: unread-after-compaction and ask-only-when-needed rules appear once", async () => {
    const out = await buildSystemPrompt({
      ...baseCtx,
      toolNames: ["read_file", "edit_file", "bash", "read_artifact", "ask_user_question"],
    });
    const unreadMentions = out.staticPrefix.match(/no longer visible is unread/g) ?? [];
    expect(unreadMentions.length).toBe(1);
    const askMentions = out.staticPrefix.match(/Ask only when needed/g) ?? [];
    expect(askMentions.length).toBe(1);
    expect(out.staticPrefix).toMatch(/Batch related questions \(≤4\)/);
    expect(out.staticPrefix).toMatch(/a text-only reply \(no tool calls\) ends the turn/);
  });
});

// The Section registry enforces (not just documents) uniqueness,
// ordering, and per-model override.
describe("section registry (assembleSections)", () => {
  const s = (name: string, order: number, text: string, source?: "core" | "model"): StaticSection => ({ name, order, source, text });

  it("orders by `order` then name, and joins with blank lines", () => {
    const out = assembleSections([s("b", 2, "B"), s("a", 1, "A"), s("c", 1, "C")]);
    // order 1 before 2; within order 1, name "a" before "c".
    expect(out).toBe("A\n\nC\n\nB\n");
  });

  it("two core sections with the same name override last-wins with a warning (no hot-path crash)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const out = assembleSections([s("dup", 0, "X"), s("dup", 1, "Y")]);
      expect(out).toBe("Y\n");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('duplicate section "dup"'));
    } finally {
      warn.mockRestore();
    }
  });

  it("lets a model section override the core section of the same name", () => {
    const out = assembleSections([s("tool-use", 0, "CORE tool policy", "core"), s("tool-use", 0, "TERSE tool policy", "model")]);
    expect(out).toContain("TERSE tool policy");
    expect(out).not.toContain("CORE tool policy");
  });

  it("a later core section overriding a model warns instead of throwing (direction is positional, not enforced)", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const out = assembleSections([s("x", 0, "M", "model"), s("x", 1, "C", "core")]);
      // Last registration wins universally; in practice model sections register
      // after core, so the deliberate core->model specialization still holds.
      expect(out).toBe("C\n");
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  // Philosophy A: capability-gated sections render only when every required
  // tool is in `have`. A section with no `requires` is always rendered.
  it("drops a section whose `requires` tool is absent, keeps it when present", () => {
    const sections: StaticSection[] = [
      { name: "always", order: 0, text: "ALWAYS" },
      { name: "gated", order: 1, requires: ["plan_update"], text: "GATED" },
    ];
    expect(assembleSections(sections, new Set(["read_file"]))).not.toContain("GATED");
    expect(assembleSections(sections, new Set(["read_file"]))).toContain("ALWAYS");
    expect(assembleSections(sections, new Set(["plan_update"]))).toContain("GATED");
  });

  it("renders every section when no `have` set is passed (back-compat)", () => {
    const sections: StaticSection[] = [{ name: "gated", order: 0, requires: ["plan_update"], text: "GATED" }];
    expect(assembleSections(sections)).toContain("GATED");
  });
});

describe("buildSystemPrompt result composition", () => {
  it("full = staticPrefix + dynamicSuffix", async () => {
    const out = await buildSystemPrompt(baseCtx);
    expect(out.full).toContain(out.staticPrefix);
    expect(out.full).toContain(out.dynamicSuffix);
    // dynamicSuffix should come after staticPrefix.
    expect(out.full.indexOf(out.dynamicSuffix)).toBeGreaterThan(out.full.indexOf(out.staticPrefix));
  });

  it("returns per-section token attribution for the static prefix", async () => {
    const out = await buildSystemPrompt(baseCtx);
    expect(out.sections?.length).toBeGreaterThan(0);
    const total = out.sections!.reduce((n, s) => n + s.tokens, 0);
    expect(total).toBeGreaterThan(0);
    expect(out.sections!.every((s) => s.name && s.text.length > 0 && s.tokens > 0)).toBe(true);
    // Soft budget holds for the current parent profile.
    expect(() => assertStaticPrefixBudget(total)).not.toThrow();
    expect(total).toBeLessThanOrEqual(STATIC_PREFIX_TARGET_TOKENS);
  });
});

describe("STATIC_PREFIX_TARGET_TOKENS budget", () => {
  it("assertStaticPrefixBudget throws when over the soft target", () => {
    expect(() => assertStaticPrefixBudget(STATIC_PREFIX_TARGET_TOKENS)).not.toThrow();
    expect(() => assertStaticPrefixBudget(STATIC_PREFIX_TARGET_TOKENS + 1)).toThrow(/over budget/);
  });

  it("assembleSectionsDetailed attributes tokens per section", () => {
    const detailed = assembleSectionsDetailed([
      { name: "a", order: 0, text: "hello world ".repeat(20) },
      { name: "b", order: 1, text: "x" },
    ]);
    expect(detailed.sections).toHaveLength(2);
    expect(detailed.sections[0]!.name).toBe("a");
    expect(detailed.sections[0]!.tokens).toBeGreaterThan(detailed.sections[1]!.tokens);
    expect(detailed.totalTokens).toBe(detailed.sections[0]!.tokens + detailed.sections[1]!.tokens);
  });
});

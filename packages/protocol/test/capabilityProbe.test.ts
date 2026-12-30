import { afterEach, describe, expect, it } from "vitest";
import { defaultCapabilities } from "../src/server/handlers/lifecycle.js";
import { FEATURE_PROBES, collectFeatureFacts, resolveFeatureFlags, type FeatureProbeFacts } from "../src/server/capabilityFeatures.js";
import { FEATURE_KEYS } from "../src/rpc.js";

const ORIGINAL_PATH = process.env.PATH;

afterEach(() => {
  if (ORIGINAL_PATH === undefined) delete process.env.PATH;
  else process.env.PATH = ORIGINAL_PATH;
});

function facts(overrides: Partial<FeatureProbeFacts> = {}): FeatureProbeFacts {
  const base = collectFeatureFacts({
    builtinTools: ["task", "task_batch", "task_team", "goal", "memory_write"],
    git: true,
    pty: true,
    workspaceWatch: true,
    runtime: {
      teamOrchestrator: true,
      goalLoopDriver: true,
      hooksEngine: true,
      mcpManager: true,
      inlineCompletion: true,
      memorySink: true,
      compactionDomain: true,
    },
  });
  return { ...base, ...overrides };
}

describe("initialize capabilities reflect host facts", () => {
  it("advertises git only when the git binary is on PATH", () => {
    process.env.PATH = "/nonexistent-codepilot-capability-probe";
    expect(defaultCapabilities().git).toBe(false);
    expect(defaultCapabilities().features?.teamIsolation).toBe(false);

    process.env.PATH = ORIGINAL_PATH;
    const live = defaultCapabilities();
    expect(typeof live.git).toBe("boolean");
    expect(live.tools).toContain("apply_patch");
    expect(live.tools).toContain("code_mode");
    expect(live.tools).not.toContain("image_gen");
  });

  it("advertises the terminal feature only when node-pty resolves", () => {
    const caps = defaultCapabilities();
    expect(typeof caps.features?.terminal).toBe("boolean");
    expect(resolveFeatureFlags(facts({ pty: false })).terminal).toBe(false);
    expect(resolveFeatureFlags(facts({ pty: true })).terminal).toBe(true);
  });

  it("advertises workspacePick only when a native folder chooser is on PATH", () => {
    process.env.PATH = "/nonexistent-codepilot-capability-probe";
    expect(defaultCapabilities().workspacePick).toBe(false);
    process.env.PATH = ORIGINAL_PATH;
    expect(typeof defaultCapabilities().workspacePick).toBe("boolean");
  });
});

describe("derived feature capability table", () => {
  it("has a probe for every advertised feature key", () => {
    expect(Object.keys(FEATURE_PROBES).sort()).toEqual([...FEATURE_KEYS].sort());
    const caps = defaultCapabilities();
    expect(Object.keys(caps.features ?? {}).sort()).toEqual([...FEATURE_KEYS].sort());
    for (const key of FEATURE_KEYS) {
      expect(typeof caps.features?.[key], key).toBe("boolean");
    }
  });

  it("all capabilities true only when all probes are satisfied", () => {
    const all = resolveFeatureFlags(facts());
    for (const key of FEATURE_KEYS) expect(all[key], key).toBe(true);
  });

  it("missing builtin tools disable the corresponding capabilities", () => {
    const flags = resolveFeatureFlags(facts({ builtinTools: new Set(["bash"]) }));
    expect(flags.task).toBe(false);
    expect(flags.team).toBe(false);
    expect(flags.backgroundSubagents).toBe(false);
    expect(flags.teamIsolation).toBe(false);
    expect(flags.goalLoops).toBe(false);
    expect(flags.memoryWrite).toBe(false);
    // Capabilities not tied to those tools stay available.
    expect(flags.mcp).toBe(true);
    expect(flags.hooks).toBe(true);
  });

  it("scopes task, team, and background capabilities to their own tools", () => {
    const taskOnly = resolveFeatureFlags(facts({ builtinTools: new Set(["task"]) }));
    expect(taskOnly.task).toBe(true);
    expect(taskOnly.team).toBe(false);
    expect(taskOnly.teamIsolation).toBe(false);
    expect(taskOnly.backgroundSubagents).toBe(true);

    const teamOnly = resolveFeatureFlags(facts({ builtinTools: new Set(["task_team"]) }));
    expect(teamOnly.task).toBe(false);
    expect(teamOnly.team).toBe(true);
    expect(teamOnly.teamIsolation).toBe(true);
    expect(teamOnly.backgroundSubagents).toBe(true);
  });

  it("missing host/runtime implementations disable their own feature only", () => {
    expect(resolveFeatureFlags(facts({ git: false })).teamIsolation).toBe(false);
    expect(resolveFeatureFlags(facts({ git: false })).team).toBe(true);
    expect(resolveFeatureFlags(facts({ workspaceWatch: false })).workspaceWatch).toBe(false);
    expect(
      resolveFeatureFlags(
        facts({
          runtime: {
            teamOrchestrator: true,
            goalLoopDriver: false,
            hooksEngine: false,
            mcpManager: false,
            inlineCompletion: false,
            memorySink: false,
            compactionDomain: false,
          },
        }),
      ),
    ).toMatchObject({
      goalLoops: false,
      hooks: false,
      mcp: false,
      inlineCompletion: false,
      memoryWrite: false,
      sessionCompactionDomain: false,
      task: true,
    });
  });
});

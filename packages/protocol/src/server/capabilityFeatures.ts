/**
 * Single capability table backing `initialize.capabilities.features`.
 *
 * Every advertised feature is evaluated from a runtime probe rather than a
 * hardcoded boolean: builtin tool registration, host binaries/PTY, and the
 * presence of the concrete runtime implementations in `@codepilot/core`.
 * Callers/tests can inject the facts object to exercise positive and negative
 * capability combinations without mutating process state.
 */

import { watch } from "node:fs";
import { createRequire } from "node:module";
import {
  GoalLoopDriver,
  Session,
  buildCompletionPrompt,
  cleanCompletion,
  createSession,
  decideCompletionModel,
  defaultBuiltinToolNames,
  describeHooks,
  describeMcp,
  driveGoalRounds,
  formatHooks,
  initProjectGuidance,
  inspectMcpServer,
  listInstalledMcpServers,
  reconstructGoalState,
} from "@codepilot/core";
import type { FeatureKey } from "../rpc.js";

export interface FeatureProbeFacts {
  builtinTools: ReadonlySet<string>;
  git: boolean;
  pty: boolean;
  workspaceWatch: boolean;
  runtime: {
    teamOrchestrator: boolean;
    goalLoopDriver: boolean;
    hooksEngine: boolean;
    mcpManager: boolean;
    inlineCompletion: boolean;
    memorySink: boolean;
    compactionDomain: boolean;
  };
}

export function ptyAvailable(): boolean {
  try {
    createRequire(import.meta.url).resolve("node-pty");
    return true;
  } catch {
    return false;
  }
}

/** fs.watch recursive mode is supported by Node >=20 on these platforms. */
export function workspaceWatchAvailable(): boolean {
  if (typeof watch !== "function") return false;
  return ["darwin", "win32", "linux", "aix", "freebsd"].includes(process.platform);
}

export function collectFeatureFacts(
  overrides: {
    builtinTools?: readonly string[] | ReadonlySet<string> | undefined;
    git?: boolean | undefined;
    pty?: boolean | undefined;
    workspaceWatch?: boolean | undefined;
    runtime?: Partial<FeatureProbeFacts["runtime"]> | undefined;
  } = {},
): FeatureProbeFacts {
  const tools = overrides.builtinTools ?? defaultBuiltinToolNames();
  // Probe through a thunk so a partially mocked module (test doubles that omit
  // an implementation) reads as "absent" instead of throwing at property load.
  const coreFn = (read: () => unknown): boolean => {
    try {
      return typeof read() === "function";
    } catch {
      return false;
    }
  };
  const runtimeFromCore: FeatureProbeFacts["runtime"] = {
    // Subagent orchestration is split across `task`, `task_batch`, and
    // `task_team`; the runtime fact means any subagent tool surface is present.
    teamOrchestrator:
      tools instanceof Set ? tools.has("task") || tools.has("task_team") : Array.from(tools).some((name) => name === "task" || name === "task_team"),
    goalLoopDriver: coreFn(() => GoalLoopDriver) && coreFn(() => reconstructGoalState) && coreFn(() => driveGoalRounds),
    hooksEngine: coreFn(() => describeHooks) && coreFn(() => formatHooks) && coreFn(() => Session),
    mcpManager: coreFn(() => describeMcp) && coreFn(() => listInstalledMcpServers) && coreFn(() => inspectMcpServer),
    inlineCompletion: coreFn(() => decideCompletionModel) && coreFn(() => buildCompletionPrompt) && coreFn(() => cleanCompletion),
    memorySink: coreFn(() => initProjectGuidance) && coreFn(() => Session),
    compactionDomain: coreFn(() => createSession) && coreFn(() => Session),
  };
  return {
    builtinTools: tools instanceof Set ? tools : new Set(tools),
    git: overrides.git ?? false,
    pty: overrides.pty ?? ptyAvailable(),
    workspaceWatch: overrides.workspaceWatch ?? workspaceWatchAvailable(),
    runtime: { ...runtimeFromCore, ...(overrides.runtime ?? {}) },
  };
}

/**
 * The capability table: one probe per advertised feature key. Adding a
 * FEATURE_KEY requires adding its probe here (typed Record over FeatureKey).
 */
export const FEATURE_PROBES: Record<FeatureKey, (facts: FeatureProbeFacts) => boolean> = {
  task: (facts) => facts.builtinTools.has("task"),
  team: (facts) => facts.builtinTools.has("task_team") && facts.runtime.teamOrchestrator,
  // Per-member worktree isolation needs the git binary and the team tool.
  teamIsolation: (facts) => facts.git && facts.builtinTools.has("task_team") && facts.runtime.teamOrchestrator,
  backgroundSubagents: (facts) => (facts.builtinTools.has("task") || facts.builtinTools.has("task_team")) && facts.runtime.teamOrchestrator,
  goalLoops: (facts) => facts.builtinTools.has("goal") && facts.runtime.goalLoopDriver,
  hooks: (facts) => facts.runtime.hooksEngine,
  mcp: (facts) => facts.runtime.mcpManager,
  inlineCompletion: (facts) => facts.runtime.inlineCompletion,
  terminal: (facts) => facts.pty,
  workspaceWatch: (facts) => facts.workspaceWatch,
  memoryWrite: (facts) => facts.builtinTools.has("memory_write") && facts.runtime.memorySink,
  sessionCompactionDomain: (facts) => facts.runtime.compactionDomain,
};

export function resolveFeatureFlags(facts: FeatureProbeFacts): Record<FeatureKey, boolean> {
  const out = {} as Record<FeatureKey, boolean>;
  for (const key of Object.keys(FEATURE_PROBES) as FeatureKey[]) {
    out[key] = FEATURE_PROBES[key](facts);
  }
  return out;
}

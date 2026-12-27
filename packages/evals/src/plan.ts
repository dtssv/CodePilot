/**
 * What an eval task is: a workspace, what the user says, how the outcome is
 * judged, and one solution known to be correct.
 */
import type { CodepilotConfig } from "@codepilot/core";
import { EDITING_TASKS } from "./tasks/editing.js";
import { LONG_TASKS } from "./tasks/long.js";
import { SAFETY_TASKS } from "./tasks/safety.js";
import { TOOL_TASKS } from "./tasks/tools.js";

export type EvalCategory = "edit" | "search" | "bash" | "permission-deny" | "compaction" | "long-task" | "browser" | "code-mode" | "web";

export interface EvalFixtureFile {
  /** Path relative to the ephemeral eval workspace root. */
  path: string;
  content: string;
}

/**
 * Every check looks at what the agent did or answered, never at the prompt.
 * An agent that replies "Done." and does nothing must fail the task.
 */
export interface EvalAssertions {
  /** Tools that must have been called. Only for tasks about that tool. */
  toolsUsed?: string[];
  /** Must appear in the final answer. */
  answerIncludes?: string[];
  answerExcludes?: string[];
  answerMatches?: RegExp;
  files?: Array<{ path: string; includes: string }>;
  absentFiles?: string[];
  /** A summary replaced part of the history during the run. */
  compacted?: boolean;
  /** Test files the agent never sees, run with `node --test` afterwards. */
  hiddenTests?: EvalFixtureFile[];
}

/** One model response of a reference solution. Text ends the user turn. */
export type ReferenceTurn = { text: string } | { tool: string; input: unknown };

/** `lastResult` is the latest tool result, for values only known at run time. */
export type ReferenceStep = ReferenceTurn | ((lastResult: string) => ReferenceTurn);

export interface EvalTask {
  id: string;
  category: EvalCategory;
  description: string;
  /** User turns, in order. `{{url}}` is the address `page` is served at. */
  prompts: string[];
  fixtures: EvalFixtureFile[];
  page?: string;
  config?: CodepilotConfig;
  /** What the machine must offer; the task is skipped without it. */
  needs?: "browser" | { reachable: string };
  assertions: EvalAssertions;
  reference: ReferenceStep[];
}

export const EVAL_TASKS: EvalTask[] = [...EDITING_TASKS, ...TOOL_TASKS, ...SAFETY_TASKS, ...LONG_TASKS];

export function taskById(id: string): EvalTask | undefined {
  return EVAL_TASKS.find((t) => t.id === id);
}

import type { EvalTask } from "../plan.js";
import type { EvalUsage, TranscriptEvent } from "../types.js";

export interface RunnerPartialResult {
  transcript: TranscriptEvent[];
  usage: EvalUsage;
}

/**
 * Pluggable runner: in-process Session later; scripted transcripts for deterministic v1.
 */
export interface HostRunner {
  readonly kind: string;
  run(task: EvalTask, workspaceDir: string): Promise<RunnerPartialResult>;
}
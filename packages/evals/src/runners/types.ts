import type { EvalTask } from "../plan.js";
import type { EvalUsage, TranscriptEvent } from "../types.js";

export interface RunnerPartialResult {
  transcript: TranscriptEvent[];
  usage: EvalUsage;
}

/** Plays a task in a prepared workspace. Throws when the run cannot be scored. */
export interface HostRunner {
  readonly kind: string;
  run(task: EvalTask, workspaceDir: string): Promise<RunnerPartialResult>;
}

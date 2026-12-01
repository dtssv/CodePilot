export { EVAL_TASKS, taskById, type EvalTask, type EvalCategory } from "./plan.js";
export { runEvalCase, assertEvalTask, materializeFixtures, type EvalRunResult } from "./harness.js";
export { writeEvalReport } from "./report.js";
export { resolveRunnerTarget, DEFAULT_DOCKER_RUNNER_PLAN, type EvalRunnerTarget } from "./docker.js";
export { createScriptedRunner, ScriptedRunner } from "./runners/scripted.js";
export {
  SessionHostRunner,
  createLiveSessionHostRunner,
  usageFromEvents,
  type LiveSessionRunnerOptions,
} from "./runners/sessionHost.js";
export type { HostRunner } from "./runners/types.js";
export { estimateCostUsd, type EvalUsage, type ModelPricing } from "./types.js";
export {
  planMatrix,
  passAtK,
  runMatrix,
  summarizeMatrix,
  formatMatrixReport,
  writeMatrixReport,
  cassettePathFor,
  heuristicAblationVariants,
  type EvalVariant,
  type MatrixArm,
  type MatrixRunRecord,
  type MatrixReport,
  type CellSummary,
  type VariantSummary,
  type RunMatrixOptions,
} from "./matrix.js";
export {
  HttpRecorder,
  withHttpRecorder,
  resolveRecordMode,
  REDACTED,
  type Cassette,
  type CassetteInteraction,
  type HttpRecorderOptions,
  type RecordReplayMode,
  type ReplayFault,
} from "./recorder.js";
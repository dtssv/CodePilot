export { unavailableReason } from "./availability.js";
export {
  DEFAULT_DOCKER_RUNNER_PLAN,
  type EvalRunnerTarget,
  resolveRunnerTarget,
} from "./docker.js";
export {
  type EvalRunResult,
  materializeFixtures,
  runEvalCase,
} from "./harness.js";
export {
  type CellSummary,
  cassettePathFor,
  type EvalVariant,
  formatMatrixReport,
  heuristicAblationVariants,
  type MatrixArm,
  type MatrixReport,
  type MatrixRunRecord,
  passAtK,
  perModel,
  planMatrix,
  type RunMatrixOptions,
  runMatrix,
  type Spread,
  spreadOf,
  summarizeMatrix,
  type VariantSummary,
  writeMatrixReport,
} from "./matrix.js";
export {
  formatOfflineReportMarkdown,
  type OfflineEvalReport,
  runOfflineEvaluations,
} from "./offline/report.js";
export {
  EVAL_TASKS,
  type EvalAssertions,
  type EvalCategory,
  type EvalTask,
  type ReferenceStep,
  taskById,
} from "./plan.js";
export {
  type Cassette,
  type CassetteInteraction,
  HttpRecorder,
  type HttpRecorderOptions,
  REDACTED,
  type RecordReplayMode,
  type ReplayFault,
  resolveRecordMode,
  withHttpRecorder,
} from "./recorder.js";
export { writeEvalReport } from "./report.js";
export { createReferenceRunner } from "./runners/reference.js";
export {
  createLiveSessionHostRunner,
  type LiveSessionRunnerOptions,
  SessionHostRunner,
  usageFromEvents,
} from "./runners/sessionHost.js";
export type { HostRunner } from "./runners/types.js";
export {
  type EvalUsage,
  estimateCostUsd,
  type ModelPricing,
  promptTokensOf,
} from "./types.js";
export { assertEvalTask, finalAnswer } from "./verify.js";

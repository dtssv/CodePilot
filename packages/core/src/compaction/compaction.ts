// Layered compaction barrel — re-exports the split modules so existing
// `compaction.js` import paths keep working.

export type {
  CacheFriendlySummaryPrefix,
  CompactionOptions,
  CompactionDecision,
  CompactionGeometry,
  CompactionPolicy,
  CompactionHardTrigger,
  SendHardBudget,
} from "./geometry.js";
export {
  shouldCompact,
  DEFAULT_COMPACTION_FRACTION,
  SOFT_COMPACTION_RATIO,
  PROVIDER_INPUT_COMPACTION_RATIO,
  HARD_TRIM_RATIO,
  FORCED_SHRINK_RATIO,
  ESTIMATOR_CALIBRATION_RATIO,
  DEFAULT_CHECKPOINT_TOKEN_THRESHOLD,
  compactionGeometry,
  resolveCompactionPolicy,
  asCompactionHardTrigger,
  asSendHardBudget,
  estimateEventTokens,
  usageSignalsCompact,
  midRunCompactPressure,
} from "./geometry.js";

export type { CompactionResult, FoldOptions, CutoffOptions } from "./fold.js";
export {
  FOLD_DEFER_TOOLS,
  DEFAULT_MAX_TOOL_RESULTS_IN_CONTEXT,
  KEEP_RECENT_TOKENS_RATIO,
  MIN_KEEP_RECENT_TOKENS,
  MIN_KEEP_RECENT_MESSAGES,
  defaultKeepRecentTokens,
  foldToolResults,
  findCutoff,
  snapCutoffToToolPairs,
  buildToolResultStub,
} from "./fold.js";

export type { ToolResultFold, PrunePlan, PlanToolResultPruneOptions } from "./prune.js";
export {
  DEFAULT_PRUNE_MIN_CHARS,
  DEFAULT_PRUNE_KEEP_MESSAGES,
  DEFAULT_PRUNE_TRIGGER_CHARS,
  planToolResultPrune,
  applyToolResultPruneOverlays,
  collectPruneOverlays,
  microFoldEventFromPlan,
} from "./prune.js";

export { SUMMARY_SYSTEM_PROMPT } from "./summarize.js";
export {
  renderTranscriptArchive,
  liveTranscript,
  rewoundIndices,
  visibleHistory,
  trimEventsToBudget,
  buildLocalHandoffSummary,
  compact,
  composeSummaryPrompt,
  mergeCompactInstructions,
  extractPlan,
  serializeForSummary,
  serializeEventsForSummary,
  serializeEventsForSummaryWithinBudget,
  hasSummaryStructure,
} from "./summarize.js";

export {
  TOOL_INPUT_SPILL_CHARS,
  TOOL_INPUT_FIELD_HEAD,
  TOOL_INPUT_FIELD_TAIL,
  measureToolInputChars,
  truncateToolCallInput,
  spillToolCallInputForContext,
} from "./toolInput.js";

export {
  extractFileLedger,
  formatFileLedger,
  mergeFileLedgers,
  type FileLedger,
} from "./fileLedger.js";
export type { SpillToolCallInputResult } from "./toolInput.js";
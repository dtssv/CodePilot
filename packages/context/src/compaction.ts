// Layered compaction barrel — re-exports the split modules so existing
// `compaction.js` import paths keep working.

export {
  ACTIVE_WORK_ITEM_CAP,
  ACTIVE_WORK_TEXT_CHARS,
  formatCompactionActiveWork,
} from "./activeWork.js";
export {
  extractFileLedger,
  type FileLedger,
  formatFileLedger,
  mergeFileLedgers,
} from "./fileLedger.js";
export type { CompactionResult, CutoffOptions } from "./fold.js";
export {
  defaultKeepRecentTokens,
  findCutoff,
  KEEP_RECENT_TOKENS_RATIO,
  MIN_KEEP_RECENT_MESSAGES,
  MIN_KEEP_RECENT_TOKENS,
  snapCutoffToToolPairs,
} from "./fold.js";
export type {
  CacheFriendlySummaryPrefix,
  CompactionAuxiliaryUsage,
  CompactionDecision,
  CompactionGeometry,
  CompactionHardTrigger,
  CompactionOptions,
  CompactionPolicy,
  SendHardBudget,
} from "./geometry.js";
export {
  asCompactionHardTrigger,
  asSendHardBudget,
  compactionGeometry,
  DEFAULT_COMPACTION_FRACTION,
  ESTIMATOR_CALIBRATION_RATIO,
  estimateEventTokens,
  FORCED_SHRINK_RATIO,
  HARD_TRIM_RATIO,
  lastObservedOutputTokens,
  MAX_KEEP_RECENT_TOKENS,
  midRunCompactPressure,
  PRECOMPUTE_LEAD_TOKENS,
  PRECOMPUTE_LEAD_WINDOW_SHARE,
  PRECOMPUTE_MAX_FAILURES,
  PRECOMPUTED_TAIL_SHARE,
  PROVIDER_INPUT_COMPACTION_RATIO,
  resolveCompactionPolicy,
  SOFT_COMPACTION_RATIO,
  shouldCompact,
  splitCachedSystemPrompt,
  usageSignalsCompact,
} from "./geometry.js";
export {
  applyToolResultPruneOverlays,
  collectCompactionFolds,
  collectPruneOverlays,
  collectReasoningStripIds,
  foldRetainedTail,
  type CompactionFold,
} from "./prune.js";
export {
  COMPACTION_RUNGS,
  type CompactionRungKind,
  type CompactionRungTrace,
} from "./rungs.js";
export {
  buildLocalHandoffSummary,
  compact,
  composeSummaryPrompt,
  extractPlan,
  hasSummaryStructure,
  liveTranscript,
  mergeCompactInstructions,
  renderTranscriptArchive,
  rewoundIndices,
  SUMMARY_SYSTEM_PROMPT,
  serializeEventsForSummary,
  serializeEventsForSummaryWithinBudget,
  serializeForSummary,
  trimEventsToBudget,
  visibleHistory,
} from "./summarize.js";
export type { SpillToolCallInputResult } from "./toolInput.js";
export {
  measureToolInputChars,
  spillToolCallInputForContext,
  TOOL_INPUT_FIELD_HEAD,
  TOOL_INPUT_FIELD_TAIL,
  TOOL_INPUT_SPILL_CHARS,
  truncateToolCallInput,
} from "./toolInput.js";

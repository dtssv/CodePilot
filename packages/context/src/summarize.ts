// Summarisation, transcript views, and hard-trim compaction pipeline.

export {
  compact,
} from "./compactRun.js";
export {
  buildLocalHandoffSummary,
  extractPlan,
  trimEventsToBudget,
} from "./hardTrim.js";
export {
  composeSummaryPrompt,
  mergeCompactInstructions,
  SUMMARY_SYSTEM_PROMPT,
} from "./summaryPrompt.js";
export type { SummarySerializationLevel } from "./summarySerialize.js";
export {
  hasSummaryStructure,
  serializeEventsForSummary,
  serializeEventsForSummaryWithinBudget,
  serializeForSummary,
} from "./summarySerialize.js";
export {
  liveTranscript,
  renderTranscriptArchive,
  rewoundIndices,
  visibleHistory,
} from "./transcriptView.js";

// Compaction economics facade over the responsibility-split compaction modules.

export type {
  CompactionEconomyHost,
  PrecompactCache,
} from "./compaction/types.js";
export {
  buildCacheFriendlySummaryPrefix,
  compactionKeepRecentTokens,
  loadCompactInstructions,
  modelWindowFor,
  runCompaction,
} from "./compaction/run.js";
export {
  cancelPrecompact,
  ensureContextUnderWindow,
  precomputeCompaction,
  refreshTitle,
  restoreDroppedFiles,
} from "./compaction/precompute.js";
export {
  recallRelevantMemories,
  runMemoryPipeline,
} from "./compaction/memoryRecall.js";
export {
  eventSequenceHash,
  historyFingerprint,
  precomputeKey,
} from "./compaction/keys.js";
export { cancelCacheWarm, scheduleCacheWarm } from "./compaction/cacheWarm.js";
export {
  recordCompactionFailure,
  tripAutoCompactBreaker,
} from "./compaction/breaker.js";

// Public compaction controls and transcript rewriting.

export type { CompactHost } from "./compaction/host.js";
export { collectCompactionActiveWork } from "./compaction/host.js";
export {
  contextWindowKnown,
  sessionMaybeCompact,
} from "./compaction/trigger.js";
export {
  clearWorkingContext,
  pinMessage,
  pinnedMessageIds,
  sessionCompact,
} from "./compaction/transcript.js";

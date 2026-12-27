/**
 * TUI state — barrel. Types and pure helpers live in
 * stateCore.ts, the reducer in stateReducer.ts; exact original export surface.
 */

export type {
  MessageRow,
  PendingPermission,
  Row,
  SubagentRun,
  ToolRow,
  TuiAction,
  TuiState,
  UiStatus,
} from "./stateCore.js";
export {
  AGENT_MODE_CYCLE,
  addUsage,
  batchEndsIdle,
  initialState,
  isRowSettled,
  nextAgentMode,
  reclaimablePrompt,
  rowKeyBase,
  rowKeys,
  settledCount,
  summarizeInput,
} from "./stateCore.js";
export { reducer } from "./stateReducer.js";

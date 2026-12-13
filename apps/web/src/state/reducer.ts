/**
 * UI state reducer — barrel. Implementation lives in
 * reduce{Core,Events}.ts; exact original export surface.
 */

export {
  addUsage,
  initialState,
  isTransientRateLimitMessage,
  reducer,
} from "./reduceCore.js";
export type {
  Action,
  Activity,
  AppState,
  SubagentRun,
  UiStatus,
} from "./reduceCore.js";

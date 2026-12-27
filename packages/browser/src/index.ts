export {
  createPlaywrightBackend,
  resolveBrowserExecutable,
} from "./backendPlaywright.js";
export type {
  BrowserExecutableOptions,
  PlaywrightBackendOptions,
} from "./backendPlaywright.js";
export { BrowserError } from "./errors.js";
export { BrowserSessionManager } from "./manager.js";
export type { BrowserSessionManagerOptions } from "./manager.js";
export { RefTable } from "./refs.js";
export type { RefNode, RefRecord, RefResolution } from "./refs.js";
export type {
  BrowserActionError,
  BrowserActionResult,
  BrowserBackend,
  BrowserCapabilities,
  BrowserImage,
  BrowserSnapshot,
  BrowserTabState,
  SnapshotNode,
} from "./types.js";
export * from "./cookieImport.js";

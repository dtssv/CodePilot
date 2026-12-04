// types.ts — public API barrel over the types/ domain modules; the
// `../types.js` import surface stays unchanged.


// Re-export the status-line config shapes (owned by statusLine.ts) so the
// public config type surface stays in one place.
export type {
  StatusLineConfig,
  StatusLinePresetConfig,
} from "./config/statusLine.js";
export * from "./types/blocks.js";
export * from "./types/config.js";
export * from "./types/events.js";
export * from "./types/hooks.js";
export * from "./types/modes.js";
export * from "./types/permissions.js";
export * from "./types/provider.js";
export * from "./types/session.js";

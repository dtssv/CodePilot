// Session factory + repository + provider construction — re-export barrel.
// Split across sessionPaths, sessionTitle, sessionIo, providers/sessionProviders,
// sessionFactory. Existing imports from "./session-utils.js" keep working.

export * from "./sessionPaths.js";
export * from "./sessionTitle.js";
export * from "./sessionIo.js";
export * from "../providers/sessionProviders.js";
export * from "./sessionFactory.js";
export * from "./session-claims.js";
/** Inline images at or above this many base64 chars move to the
 * artifact store instead of bloating the JSONL line. */
export const IMAGE_OFFLOAD_BYTES = 8 * 1024;

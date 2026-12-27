// Session factory + repository + provider construction — re-export barrel.
// Split across sessionPaths, sessionTitle, sessionIo, providers/sessionProviders,
// sessionFactory. Existing imports from "./sessionUtils.js" keep working.

export * from "@codepilot/session-store/paths.js";
export * from "@codepilot/session-store/cwdSidecar.js";
export {
  getSessionIndex,
  resetSessionIndex,
} from "@codepilot/session-store/derivedIndex.js";
export * from "@codepilot/context/sessionTitle.js";
export * from "@codepilot/session-store/sessionIo.js";
export * from "@codepilot/providers/sessionProviders.js";
export * from "./sessionFactory.js";
export * from "./sessionClaims.js";

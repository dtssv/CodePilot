// Hook system: external scripts/handlers at agent lifecycle events
// (PreToolUse, PostToolUse, Stop, etc.) that observe or block tool execution.
// Exit 0 = OK; exit 2 = BLOCK (stderr = reason); other nonzero = warning.
// Handlers may emit JSON (decision, feedback, updatedInput, updatedResult, prompt).
// Split by concept: hookEvents (vocabulary), hookEngine (event semantics),
// hookRunner (execution mechanics), hooks-handlers (handler dispatch),
// hooks-trust (hash trust store). This facade keeps `from "./hooks.js"` stable.

export {
  bindScriptContent,
  hashCommand,
  trustSubject,
  HookTrustStore,
} from "./hooksTrust.js";
export {
  interpretDecision,
  extractJson,
  matchDiscriminator,
  dispatchHook,
  runCommandHook,
  runHttpHook,
  runMcpToolHook,
  runPromptHook,
  runAgentHook,
} from "./hooksHandlers.js";
export type {
  HookDecision,
  HookRawResult,
  HookResolvers,
} from "./hooksHandlers.js";
export {
  ALL_HOOK_EVENTS,
  DEFAULT_MATCH_FIELD,
  hookLabel,
} from "./hookEvents.js";
export type {
  HookEvent,
  HookEntry,
  PreHookResult,
  PostHookResult,
  UserPromptHookResult,
  SimpleHookResult,
} from "./hookEvents.js";
export { HookEngine } from "./hookEngine.js";
export { HookRunner } from "./hookRunner.js";

// Layered system prompt — public facade.
// Implementation lives in `./systemPrompt/` (blocks + profiles + build).
// Sub-agents use dedicated specialist templates in `./systemPrompt/subagentPrompt.ts`.

export type {
  EnvironmentProvider,
  EnvironmentSnapshot,
  GitStatus,
} from "@codepilot/platform/env.js";

export {
  assembleSections,
  assembleSectionsDetailed,
  type SectionTokenReport,
  type StaticSection,
} from "./assemble.js";
export {
  assertStaticPrefixBudget,
  buildSystemPrompt,
  composeSystemPromptFull,
  refreshVolatileSystemPrompt,
  renderPlanBlock,
  STATIC_PREFIX_TARGET_TOKENS,
  staticPrefixBudget,
  warnStaticPrefixBudget,
} from "./build.js";
export {
  buildVolatileSections,
  type VolatileSection,
} from "./harness.js";
export {
  diffVolatileInjections,
  hashVolatileText,
  latestInjectionHashes,
  renderInjectedVolatile,
  type VolatileInjectionDelta,
  type VolatileInjectionSection,
} from "./incrementalInject.js";
export {
  builtinFamilyInstructions,
  detectModelFamily,
  type ModelFamily,
  resolveModelInstructions,
} from "./modelFamily.js";
export {
  blocksForContext,
  PARENT_BLOCKS,
  PROFILE_BLOCKS,
  type PromptProfile,
  resolvePromptProfile,
  SUBAGENT_EXPLORE_BLOCKS,
  SUBAGENT_PLAN_BLOCKS,
  SUBAGENT_WORKER_BLOCKS,
} from "./profiles.js";
export {
  buildSubagentSystemPrompt,
  renderSubagentRole,
  SUBAGENT_PLAN_ROLE_BLOCK,
  SUBAGENT_ROLE_BLOCK,
  subagentStaticBody,
} from "./subagentPrompt.js";
export type {
  OutputStyle,
  SubagentPromptProfile,
  SystemPromptContext,
  SystemPromptResult,
} from "./types.js";

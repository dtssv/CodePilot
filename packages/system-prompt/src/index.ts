// Layered system prompt — public facade.
// Implementation lives in `./systemPrompt/` (blocks + profiles + build).
// Sub-agents use dedicated specialist templates in `./systemPrompt/subagentPrompt.ts`.

export type {
  OutputStyle,
  SubagentPromptProfile,
  SystemPromptContext,
  SystemPromptResult,
} from "./types.js";

export {
  assembleSections,
  assembleSectionsDetailed,
  type StaticSection,
  type SectionTokenReport,
} from "./assemble.js";
export {
  SUBAGENT_ROLE_BLOCK,
  SUBAGENT_PLAN_ROLE_BLOCK,
  renderSubagentRole,
  subagentStaticBody,
  buildSubagentSystemPrompt,
} from "./subagentPrompt.js";
export {
  PARENT_BLOCKS,
  SUBAGENT_EXPLORE_BLOCKS,
  SUBAGENT_PLAN_BLOCKS,
  SUBAGENT_WORKER_BLOCKS,
  PROFILE_BLOCKS,
  resolvePromptProfile,
  blocksForContext,
  type PromptProfile,
} from "./profiles.js";
export {
  buildVolatileSections,
  type VolatileSection,
} from "./harness.js";
export {
  buildSystemPrompt,
  refreshVolatileSystemPrompt,
  renderPlanBlock,
  STATIC_PREFIX_TARGET_TOKENS,
  staticPrefixBudget,
  warnStaticPrefixBudget,
  assertStaticPrefixBudget,
} from "./build.js";

export type { EnvironmentProvider, EnvironmentSnapshot, GitStatus } from "@codepilot/environment/env.js";

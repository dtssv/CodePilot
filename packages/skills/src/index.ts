// Public barrel for @codepilot/skills. Deep subpath imports remain the
// precise access; this entry re-exports the modules already public in the
// package exports map.

export * from "./builtinCommands.js";
export * from "./customAgents.js";
export * from "./skillArchive.js";
export * from "./skillParse.js";
export * from "./skillPaths.js";
export * from "./skills.js";
export * from "./slashCommands.js";
// The two discovery option types share a name across modules; resolve the
// star ambiguity in favor of the skill discovery shape and keep the agent
// shape reachable under a domain-qualified alias.
export type { DiscoverOptions } from "./skills.js";
export type { DiscoverOptions as CustomAgentDiscoverOptions } from "./customAgents.js";

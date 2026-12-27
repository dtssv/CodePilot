// Config loading and validation. Single zod schema (`CodepilotConfigSchema`),
// merged low→high: defaults, ~/.codepilot/config.json, <cwd>/.codepilot/config.json,
// env vars, caller overrides. String values support ${ENV_VAR} / ${ENV_VAR:-default}
// interpolation. Prefer `loadConfigWithSources` for per-layer source info.
// This barrel preserves the `./config.js` import surface.

export * from "./load.js";
export * from "./merge.js";
export * from "@codepilot/platform/configPaths.js";
export * from "./schema.js";

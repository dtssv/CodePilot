// Which tools ride the provider `tools[]` array vs deferred discovery
// (code_mode tools.search / tools.call). Exposure is self-declared on each
// ToolDef (`exposure`); this module only evaluates it — there is no central
// allowlist to drift out of sync with the registry.

import type { ToolDef } from "./types.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";

/**
 * Evaluate a tool's effective wire exposure. Plugins are always deferred
 * regardless of declaration: a plugin is third-party code whose schemas have
 * not been reviewed for the wire, so its self-declaration is not honored.
 * MCP tools carry the exposure their server/tool config resolved to at
 * registration. Builtins default to deferred when they declare nothing.
 */
export function toolExposure(tool: ToolDef): NonNullable<ToolDef["exposure"]> {
  if (tool.source === "plugin") return "deferred";
  return tool.exposure ?? "deferred";
}

/** True when this tool may appear in the provider tools array under deferred wire. */
export function isDirectWireTool(tool: ToolDef): boolean {
  return toolExposure(tool) === "direct" || toolExposure(tool) === "directModelOnly";
}

/** True when tool search may surface the tool. */
export function isDeferredWireTool(tool: ToolDef): boolean {
  const exposure = toolExposure(tool);
  return exposure === "deferred" || exposure === "deferredModelOnly";
}

/** True when a nested code-mode call may dispatch the tool. */
export function isCodeModeCallableTool(tool: ToolDef): boolean {
  const exposure = toolExposure(tool);
  return exposure === "direct" || exposure === "deferred" || exposure === "codeModeOnly";
}

/** True when discovery may activate the tool onto a later provider wire.
 * Plugins are excluded even though their effective exposure is deferred:
 * third-party schemas never cross into the provider tools array without the
 * host's explicit trust posture changing. `codeModeOnly` is a strict terminal
 * reachability class, not a deferred state waiting for promotion. */
export function isSearchActivatableTool(tool: ToolDef): boolean {
  if (tool.source === "plugin") return false;
  const exposure = toolExposure(tool);
  return exposure === "deferred" || exposure === "deferredModelOnly";
}

/**
 * Whether to shrink the wire set to the tools self-declared `direct`.
 * Default on when code_mode is enabled; `deferredWire: false` or
 * `codeMode.enabled: false` restores the full advertise table.
 */
export function resolveDeferredWire(
  config: Pick<CodepilotConfig, "codeMode"> | undefined,
): boolean {
  if (config?.codeMode?.enabled === false) return false;
  return config?.codeMode?.deferredWire !== false;
}

/** Keep only direct-wire tools (order preserved). */
export function filterDirectWireTools(tools: readonly ToolDef[]): ToolDef[] {
  return tools.filter(isDirectWireTool);
}

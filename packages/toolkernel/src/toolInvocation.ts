// Canonical invocation metadata persisted on tool lifecycle events.

import type { ToolDef } from "./types.js";
import type { ToolErrorInfo, ToolInvocationInfo, ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";

export function invocationForTool(tool: ToolDef | undefined): ToolInvocationInfo {
  const source = tool?.source ?? "builtin";
  return {
    source,
    ...(source === "mcp" && tool?.mcpMeta
      ? { mcpServer: tool.mcpMeta.server, mcpToolName: tool.mcpMeta.toolName }
      : {}),
    ...(source === "plugin" && tool?.pluginMeta
      ? { pluginName: tool.pluginMeta.pluginName }
      : {}),
  };
}

/** Canonical terminal audit row for a model-issued call that never entered
 * execution. No input is copied: the row carries only correlation, provenance,
 * and the structured reason the call was not run. */
export function unexecutedInvocationFinished(
  tc: ToolUseBlock,
  tool: ToolDef | undefined,
  error: ToolErrorInfo,
): Extract<Event, { type: "tool_invocation" }> {
  return {
    type: "tool_invocation",
    invocationId: tc.id,
    name: tc.name,
    phase: "finished",
    invocation: invocationForTool(tool),
    ok: false,
    error,
  };
}

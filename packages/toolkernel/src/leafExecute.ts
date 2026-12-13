// Leaf tool execution contracts: the dependency bundle for running a nested
// tool with the full safety path, plus the executor signature the composition
// root injects into the agent loop. Leaf module — type vocabulary only.

import type { ToolRegistry, ToolContext, ToolResult } from "./types.js";
import type { AgentMode } from "@codepilot/contracts/modes.js";
import type { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { HookEngine } from "@codepilot/hooks/hooks.js";
import type { PermissionRequest, PermissionResolution } from "@codepilot/contracts/permissions.js";

export interface LeafExecuteDeps {
  tools: ToolRegistry;
  mode: AgentMode;
  permissions: PermissionEngine;
  hooks?: HookEngine;
  onPermissionRequest?: (req: PermissionRequest) => Promise<PermissionResolution>;
  /** Base context (cwd, sandbox, artifacts, …) shared with the outer tool. */
  ctx: ToolContext;
  signal?: AbortSignal;
}

export type LeafExecutor = (
  name: string,
  input: unknown,
  deps: LeafExecuteDeps,
) => Promise<ToolResult>;

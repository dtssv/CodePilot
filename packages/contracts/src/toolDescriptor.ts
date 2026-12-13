/** The permission-relevant metadata contract of a tool, decoupled from the
 * full runtime ToolDef (which carries zod schemas, the execute closure and
 * the tool context). Permission decisions are pure functions of this shape —
 * the engine never needs to invoke a tool to judge it. Declared with method
 * syntax so a ToolDef whose input type is narrower still satisfies the shape. */

import type { NetworkTarget, PermissionLevel } from "./permissions.js";

export interface ToolPermissionDescriptor {
  name: string;
  permission: PermissionLevel;
  /** Origin of the tool. Builtins omit this (treated as builtin for cache sort). */
  source?: "builtin" | "mcp" | "plugin";
  /** Container tool: its own call runs no side effect, it only issues other
   * tool calls. The permission engine does not prompt for the container
   * itself; `deny`/`ask` rules and every safety floor still apply. */
  container?: boolean;
  /** For `source: "mcp"`: server identity plus the self-reported destructive
   * hint, used only to make approval stricter — never to grant privilege. */
  mcpMeta?: {
    server: string;
    toolName: string;
    jsonSchema: unknown;
    destructiveHint?: boolean;
  };
  /** For `source: "plugin"`: trusted host-derived plugin identity. */
  pluginMeta?: {
    pluginName: string;
  };
  /** For `network`-tier tools: the hosts this call will contact, so the
   * permission policy can approve by domain. Undefined when the target cannot
   * be determined (→ ask). Must be pure and cheap — it runs on every preflight. */
  networkTarget?(
    input: unknown,
    cfg?: { webSearch?: import("./config.js").WebSearchConfig },
  ): NetworkTarget | undefined;
}

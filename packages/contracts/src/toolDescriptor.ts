/** The permission-relevant metadata contract of a tool, decoupled from the
 * full runtime ToolDef (which carries zod schemas, the execute closure and
 * the tool context). Permission decisions are pure functions of this shape —
 * the engine never needs to invoke a tool to judge it. Declared with method
 * syntax so a ToolDef whose input type is narrower still satisfies the shape. */

import type { WebSearchConfig } from "./config.js";
import type { PermissionMode } from "./modes.js";
import type { NetworkTarget, PermissionLevel } from "./permissions.js";
import type { ResolvedSandbox } from "./sandbox.js";

/** Read-only execution facts a tool may use for semantic permission refinement.
 * The values are snapshots of the same policy inputs the generic matrix uses;
 * they are not grants and must never be mutated by the tool. */
export interface ToolPermissionCheckContext {
  cwd: string;
  permissionMode: PermissionMode;
  /** Active sandbox policy, absent when sandboxing is off or unresolved. */
  sandbox?: ResolvedSandbox | undefined;
  /** True only when an OS backend actually jails process execution. */
  sandboxOsEnforced?: boolean | undefined;
  webSearch?: WebSearchConfig | undefined;
}

/** A tool-authored refinement of the generic permission decision. The result
 * vocabulary is deliberately restrictive-only: `undefined` means the tool has
 * no additional semantic constraint; `ask`/`deny` tighten the outcome. There
 * is no `allow` result because semantic knowledge may never authorize what
 * rules, floors, sandbox, network, or mode policy did not already allow. */

export type ToolPermissionRefinement =
  | {
      decision: "ask";
      reason: string;
      severity?: "hard" | "soft" | undefined;
      /** Whether an explicit configured or session allow rule may vouch for
       * this semantic ask. Defaults true: severity controls automatic
       * adjudication, while a human-authored rule is an explicit grant. */
      ruleSettleable?: boolean | undefined;
      /** Stable tool-policy detail to record when this refinement is the
       * deciding cause. Omit for ordinary `tool-semantic` provenance. */
      policyDetail?: string | undefined;
    }
  | { decision: "deny"; reason: string };

/** How a call's input maps to the target a permission decision is about.
 * This is metadata for adjudication plumbing, not a grant: the complete sealed
 * input always goes through the authoritative permission evaluation even when
 * a streaming precheck is allowed to start earlier. */
export type ToolPermissionDomain =
  | {
      kind: "path";
      /** Root input member carrying the filesystem path the call centres on. */
      inputField: string;
      /** Permits stream-time adjudication as soon as this root string member
       * closes. Reserve this for tools whose interactive decision is completely
       * determined by that target; seal-time adoption remains byte-exact and
       * the completed input is always rechecked. */
      streamingPrecheck?: true | undefined;
    }
  /** The complete input payload determines the permission-relevant effect. */
  | { kind: "content" }
  /** One call touches several independent targets, so no single root input
   * member can represent the permission decision. */
  | { kind: "multi-target" };

export interface ToolPermissionDescriptor {
  name: string;
  permission: PermissionLevel;
  /** Origin of the tool. Builtins omit this (treated as builtin for cache sort). */
  source?: "builtin" | "mcp" | "plugin" | undefined;
  /** Container tool: its own call runs no side effect, it only issues other
   * tool calls. The permission engine does not prompt for the container
   * itself; `deny`/`ask` rules and every safety floor still apply. */
  container?: boolean | undefined;
  /** For `source: "mcp"`: server identity plus the self-reported destructive
   * hint, used only to make approval stricter — never to grant privilege. */
  mcpMeta?:
    | {
        server: string;
        toolName: string;
        jsonSchema: unknown;
        destructiveHint?: boolean | undefined;
      }
    | undefined;
  /** For `source: "plugin"`: trusted host-derived plugin identity. */
  pluginMeta?:
    | {
        pluginName: string;
      }
    | undefined;
  /** Declarative mapping from input shape to permission target. Optional while
   * existing tool surfaces migrate; hosted tool registration supplies a
   * fail-safe content domain when third-party tools omit it. */
  permissionDomain?: ToolPermissionDomain | undefined;
  /** For `network`-tier tools: the hosts this call will contact, so the
   * permission policy can approve by domain. Undefined when the target cannot
   * be determined (→ ask). Must be pure and cheap — it runs on every preflight. */
  networkTarget?(input: unknown, cfg?: { webSearch?: WebSearchConfig | undefined }): NetworkTarget | undefined;
  /** Input-aware semantic refinement evaluated before the generic permission
   * matrix and composed monotonically with it. Runs on the prepared but not yet
   * schema-validated input, so implementations must tolerate malformed values;
   * use the tool schema to narrow internally when needed. Must be pure, cheap,
   * and synchronous — never IO, never mutation. Returning `ask` or `deny` can
   * only make the final decision stricter; it can never override a deny, an
   * explicit ask, sensitive/.git/system-root floors, sandbox or network gates. */
  checkPermissions?(input: unknown, ctx: ToolPermissionCheckContext): ToolPermissionRefinement | undefined;
}

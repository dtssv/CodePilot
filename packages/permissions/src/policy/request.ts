// The input of one policy evaluation and the facts derived from it once.

import type { PermissionMode } from "@codepilot/contracts/modes.js";
import type { PermissionDecision, PolicyProvenance } from "@codepilot/contracts/permissions.js";
import type { ToolPermissionDescriptor } from "@codepilot/contracts/toolDescriptor.js";
import { extractPrimaryArg, extractWritePaths } from "../bashRules.js";
import { type BashView, bashViewOf, bashWritePaths } from "../bashView.js";
import type { NetworkApproval, NetworkTarget } from "../networkDomains.js";

export interface PolicyDecisionRules {
  allow: string[];
  ask: string[];
  deny: string[];
}

export interface PolicyDecisionInput {
  tool: Pick<ToolPermissionDescriptor, "name" | "permission" | "source" | "mcpMeta" | "networkTarget" | "container" | "checkPermissions">;
  input: unknown;
  cwd: string;
  mode?: PermissionMode | undefined;
  rules?: Partial<PolicyDecisionRules> | undefined;
  /** Session-scoped "always allow" grants. Fallback strength: consulted only
   * when every override-strength input (config rules, floors, mode defaults)
   * leaves the call at an ask — they answer asks, never overturn a deny or
   * an allow, and never settle the hard floors (sensitive paths, .git
   * metadata, workspace boundary, sandbox expansion, escalation) where the
   * execution-time context is the point of the floor. */
  fallbackAllow?: string[] | undefined;
  /** Rule-layer attribution data, highest-precedence scope first: when a
   * rule causes the decision, the provenance names which layer that rule
   * lives in. Scan order is the precedence order — a duplicate string
   * attributes to the first-listed layer that defines it. Pure metadata:
   * never changes any verdict. */
  ruleScopes?:
    | Array<{
        scope: import("@codepilot/contracts/permissions.js").PermissionRuleScope;
        rules: {
          [K in keyof PolicyDecisionRules]?: PolicyDecisionRules[K] | undefined;
        };
      }>
    | undefined;
  /** Extra roots treated as inside the working set (defaults to [cwd]). */
  workingSetRoots?: string[] | undefined;
  /** Host-declared additional read-only programs — classified exactly like
   * the built-in unconditional entries when chaining coverage is decided. */
  extraReadOnlyPrograms?: ReadonlySet<string> | undefined;
  workspaceBoundary?: "ask" | "deny-write" | "deny-read-write" | undefined;
  workspaceBoundaryRead?: "ask" | "allow" | undefined;
  /** True when a prior session escalation grant covers this bash command. */
  escalationGranted?: boolean | undefined;
  /** True when a path outside the working set needs an interactive sandbox-expand prompt. */
  sandboxExpandFor?: ((path: string) => boolean) | undefined;
  /** Auto-approve `suggest_mode` tool calls without prompting. */
  autoAcceptModeSuggestions?: boolean | undefined;
  /** Policy for `memory_write` outside yolo mode (defaults to `"explicit"`). */
  memoryAgentWrite?: "explicit" | "free" | undefined;
  /** When an active sandbox confines file writes, returns true if `path` is within writable roots. */
  sandboxWriteAllowed?: ((path: string) => boolean) | undefined;
  /** True when an active OS sandbox jails `bash` execution. */
  sandboxOsEnforced?: boolean | undefined;
  /** True when the active sandbox uses the deny-default strict read model. */
  sandboxStrictRead?: boolean | undefined;
  /** True when the active sandbox restricts egress (network "off" / "proxy").
   * Absent or false = full egress, so curl/wget uploads are not auto-allowed. */
  sandboxNetworkRestricted?: boolean | undefined;
  /** Hosts a network-tier call contacts (web_fetch URL host / web_search
   * provider). Omit to derive it from `tool.networkTarget(input)` without a
   * search config; `null` = already derived by the caller, nothing known. */
  networkTarget?: NetworkTarget | null | undefined;
  /** Execution facts passed to `tool.checkPermissions`. Pure policy callers
   * may omit it; cwd/mode then form the minimal context. */
  permissionCheckContext?: Parameters<NonNullable<ToolPermissionDescriptor["checkPermissions"]>>[1] | undefined;
  /** Network-tier approval: `"ask"` (default) approves by domain; `"full"`
   * restores the legacy auto-allow (`permissions.network: "full"`). */
  networkApproval?: NetworkApproval | undefined;
  /** Read-before-write probe: true when the path exists on disk but its
   * content is not in the model's working knowledge this session (never
   * read, or read and later evicted by compaction). Blind-overwriting such a
   * file destroys content nobody in the loop has seen, so the write asks. */
  unreadWriteTarget?: ((path: string) => boolean | "unobserved" | "evicted") | undefined;
}

export type PolicyDecisionResult = { decision: PermissionDecision; reason: string } | "ask";

/** What a policy step concluded; the driver adds severity and step name. */
export interface StepVerdict {
  decision: PermissionDecision | "ask";
  reason: string;
  provenance: PolicyProvenance;
}

export const allow = (reason: string, provenance: PolicyProvenance): StepVerdict => ({ decision: "allow", reason, provenance });
export const ask = (reason: string, provenance: PolicyProvenance): StepVerdict => ({ decision: "ask", reason, provenance });
export const deny = (reason: string, provenance: PolicyProvenance): StepVerdict => ({ decision: "deny", reason, provenance });

export interface PolicyFacts {
  req: PolicyDecisionInput;
  mode: PermissionMode;
  roots: string[];
  /** The command / path / url the call centres on. */
  primary: string | undefined;
  /** Present only for bash. */
  view: BashView | undefined;
  /** Files the call writes: absolute for bash, as given for file tools. */
  writes: string[];
  /** Hosts a network-tier call contacts. */
  network: NetworkTarget | undefined;
}

export function policyFacts(req: PolicyDecisionInput): PolicyFacts {
  const { tool, input, cwd } = req;
  const primary = extractPrimaryArg(tool.name, input);
  const view = bashViewOf(tool.name, input, cwd);
  const paths = view ? bashWritePaths(view) : extractWritePaths(tool.name, input);
  return {
    req,
    mode: req.mode ?? "ask",
    roots: req.workingSetRoots ?? [cwd],
    primary,
    view,
    writes: view || paths.length > 0 || !primary || tool.permission === "execute" ? paths : [primary],
    network: networkOf(req),
  };
}

/** MCP tools name no URL, so only native network tools have a target. */
function networkOf(req: PolicyDecisionInput): NetworkTarget | undefined {
  if (req.tool.permission !== "network" || req.tool.mcpMeta) return undefined;
  return req.networkTarget !== undefined ? (req.networkTarget ?? undefined) : safeNetworkTarget(req.tool, req.input);
}

/** `tool.networkTarget(input)`, never throwing (a bad input just means "unknown → ask"). */
export function safeNetworkTarget(tool: Pick<ToolPermissionDescriptor, "networkTarget">, input: unknown): NetworkTarget | undefined {
  try {
    return tool.networkTarget?.(input as never);
  } catch {
    return undefined;
  }
}

// Pure permission policy decision function (no IO, no UI, no engine state).
// Evaluates a tool call against rules, sensitive-path floor, workspace boundary,
// and mode defaults so policy logic can be unit-tested with plain data tables.

import { isAbsolute, resolve } from "node:path";
import type { PermissionDecision, PermissionMode } from "../types.js";
import type { ToolDef } from "../tools/types.js";
import {
  checkDangerousCommand,
  checkNetworkUpload,
  gitMetadataWriteHit,
  isInsideWorkingSet,
  sensitivePathHit,
} from "../sandbox/sandbox.js";
import {
  effectiveBashCwd,
  extractBashWriteTargets,
  gitConfigMutationHit,
  isReadOnlyCommand,
  parseCommand,
} from "./commandSafety.js";
import {
  READ_ONLY_RULE,
  bashAllowRule,
  bashSensitiveReadHit,
  extractPrimaryArg,
  extractWritePaths,
  firstMatch,
  firstSegmentMatch,
  isSandboxEscalation,
} from "./bashRules.js";
import {
  allHostsCoveredByDomainRules,
  domainRuleFor,
  firstDomainRuleMatchAnyHost,
  isPreapprovedTarget,
  type NetworkApproval,
  type NetworkTarget,
} from "./networkDomains.js";

export interface PolicyDecisionRules {
  allow: string[];
  ask: string[];
  deny: string[];
}

export interface PolicyDecisionInput {
  tool: Pick<ToolDef, "name" | "permission" | "mcpMeta" | "networkTarget" | "container">;
  input: unknown;
  cwd: string;
  mode?: PermissionMode;
  rules?: Partial<PolicyDecisionRules>;
  /** Extra roots treated as inside the working set (defaults to [cwd]). */
  workingSetRoots?: string[];
  workspaceBoundary?: "ask" | "deny-write" | "deny-read-write";
  workspaceBoundaryRead?: "ask" | "allow";
  /** True when a prior session escalation grant covers this bash command. */
  escalationGranted?: boolean;
  /** True when a path outside the working set needs an interactive sandbox-expand prompt. */
  sandboxExpandFor?: (path: string) => boolean;
  /** Auto-approve `suggest_mode` tool calls without prompting. */
  autoAcceptModeSuggestions?: boolean;
  /** Policy for `memory_write` outside yolo mode (defaults to `"explicit"`). */
  memoryAgentWrite?: "explicit" | "free";
  /** When an active sandbox confines file writes, returns true if `path` is within writable roots. */
  sandboxWriteAllowed?: (path: string) => boolean;
  /** True when an active OS sandbox jails `bash` execution. */
  sandboxOsEnforced?: boolean;
  /** True when the active sandbox restricts egress (network "off" / "proxy").
   * Absent or false = full egress, so curl/wget uploads are not auto-allowed. */
  sandboxNetworkRestricted?: boolean;
  /** Hosts a network-tier call contacts (web_fetch URL host / web_search
   * provider). Omit to derive it from `tool.networkTarget(input)` without a
   * search config; `null` = already derived by the caller, nothing known. */
  networkTarget?: NetworkTarget | null;
  /** Network-tier approval: `"ask"` (default) approves by domain; `"full"`
   * restores the legacy auto-allow (`permissions.network: "full"`). */
  networkApproval?: NetworkApproval;
}

export type PolicyDecisionResult =
  | { decision: PermissionDecision; reason: string }
  | "ask";

const READ_BOUNDARY_TOOLS = new Set(["read_file", "grep", "glob", "ls", "read_image"]);

/** `tool.networkTarget(input)`, never throwing (a bad input just means "unknown → ask"). */
function safeNetworkTarget(
  tool: Pick<ToolDef, "networkTarget">,
  input: unknown,
): NetworkTarget | undefined {
  try {
    return tool.networkTarget?.(input as never);
  } catch {
    return undefined;
  }
}
const SENSITIVE_SYSTEM_ROOTS = ["/etc", "/boot", "/System", "/usr/bin", "/usr/sbin", "/bin", "/sbin"];

/**
 * Pure policy evaluation for one tool call:
 * 1. deny rules (absolute, with bash subcommand expansion)
 * 2. sensitive-path & .git metadata floor (file-tool writes and bash write targets)
 * 3. workspace boundary (deny-write / deny-read-write / read-ask) & out-of-sandbox write expand
 * 4. ask rules
 * 5. per-command sandbox escalation (a session grant allows; otherwise ask)
 * 6. allow rules (dangerous bash commands still prompt unless precisely matched)
 * 7. collaboration-mode switches & memory_write policy
 * 8. mode defaults & sandbox-confined auto-allows; network-tier tools allow a
 *    pre-approved GET host and otherwise ask (P0-2b)
 * Network-tier tools also match `<tool>(domain:<host>)` rules in 1 / 4 / 6.
 */
export function evaluatePermissionPolicy(req: PolicyDecisionInput): PolicyDecisionResult {
  const { tool, input, cwd } = req;
  const mode: PermissionMode = req.mode ?? "ask";
  const allowRules = req.rules?.allow ?? [];
  const askRules = req.rules?.ask ?? [];
  const denyRules = req.rules?.deny ?? [];
  const roots = req.workingSetRoots ?? [cwd];
  const boundary = req.workspaceBoundary ?? "ask";
  const boundaryRead = req.workspaceBoundaryRead ?? "ask";
  const memoryAgentWrite = req.memoryAgentWrite ?? "explicit";

  const primary = extractPrimaryArg(tool.name, input);
  const bash = tool.name === "bash" && primary !== undefined ? parseCommand(primary) : undefined;

  // Network-tier target (web_fetch URL host / web_search provider). MCP tools
  // name no URL; they keep the destructiveHint rule in step 8.
  const netTarget =
    tool.permission === "network" && !tool.mcpMeta
      ? req.networkTarget !== undefined
        ? (req.networkTarget ?? undefined)
        : safeNetworkTarget(tool, input)
      : undefined;
  const netHost = netTarget?.hosts[0];
  const netHosts = netTarget?.hosts ?? [];

  // 1. Absolute deny rules. A multi-host call (search with fallbacks) is
  // denied when ANY host it may contact matches a deny rule.
  const deny = bash
    ? firstSegmentMatch(denyRules, primary!, bash)
    : (firstMatch(denyRules, tool.name, primary, input) ??
      firstDomainRuleMatchAnyHost(denyRules, tool.name, netHosts));
  if (deny) return { decision: "deny", reason: `matched deny rule "${deny}"` };

  const bashCwd = bash ? effectiveBashCwd(input, cwd) : cwd;
  // Files a bash command writes: redirections plus file-copy/download/edit/extraction destinations.
  const bashWrites = bash && primary ? extractBashWriteTargets(primary, bash) : [];

  // 2. Sensitive-path and workspace .git metadata floor.
  if (tool.permission === "write" && tool.name !== "bash") {
    const writePaths = extractWritePaths(tool.name, input);
    const candidates = writePaths.length > 0 ? writePaths : primary ? [primary] : [];
    for (const p of candidates) {
      if (sensitivePathHit(p, "write", cwd) || gitMetadataWriteHit(p, cwd)) return "ask";
    }
  }
  for (const p of bashWrites) {
    if (sensitivePathHit(p, "write", bashCwd) || gitMetadataWriteHit(p, bashCwd)) return "ask";
  }
  if (bash && gitConfigMutationHit(bash)) return "ask";
  if (bash && primary && bashSensitiveReadHit(primary, bashCwd)) return "ask";
  if (bash && primary) {
    for (const root of SENSITIVE_SYSTEM_ROOTS) {
      if (new RegExp(`(^|\\s|=|"|')${root}(/|\\s|$)`).test(primary)) {
        const danger = checkDangerousCommand(primary);
        if (!isReadOnlyCommand(primary) || danger.dangerous) return "ask";
        break;
      }
    }
  }

  // 3. Workspace boundary checks.
  if (boundary !== "ask") {
    const outside = (p: string): boolean => {
      const abs = isAbsolute(p) ? resolve(p) : resolve(bashCwd, p);
      return !isInsideWorkingSet(abs, cwd, roots);
    };
    const writePaths =
      tool.permission === "write" && tool.name !== "bash"
        ? extractWritePaths(tool.name, input)
        : [];
    for (const p of [...writePaths, ...bashWrites]) {
      if (outside(p)) {
        return {
          decision: "deny",
          reason: `write outside the workspace boundary (${boundary}): ${p}`,
        };
      }
    }
    if (boundary === "deny-read-write" && tool.permission === "read" && primary && outside(primary)) {
      return {
        decision: "deny",
        reason: `read outside the workspace boundary (deny-read-write): ${primary}`,
      };
    }
  }
  if (
    boundaryRead === "ask" &&
    boundary !== "deny-read-write" &&
    tool.permission === "read" &&
    READ_BOUNDARY_TOOLS.has(tool.name) &&
    primary &&
    !isInsideWorkingSet(primary, cwd, roots)
  ) {
    return "ask";
  }

  // Out-of-sandbox writes always ask so the user can grant the folder before
  // the tool-layer path guard rejects it. Paths already inside the working set
  // are exempt.
  if (req.sandboxExpandFor) {
    const writePaths = extractWritePaths(tool.name, input);
    const candidates = bash ? bashWrites : writePaths.length > 0 ? writePaths : primary ? [primary] : [];
    for (const p of candidates) {
      const abs = isAbsolute(p) ? resolve(p) : resolve(bashCwd, p);
      if (isInsideWorkingSet(abs, cwd, roots)) continue;
      if (req.sandboxExpandFor(p)) return "ask";
    }
  }

  // 4. Explicit ask rules. Like deny, a rule covering ANY contacted host asks.
  const ask = bash
    ? firstSegmentMatch(askRules, primary!, bash)
    : (firstMatch(askRules, tool.name, primary, input) ??
      firstDomainRuleMatchAnyHost(askRules, tool.name, netHosts));
  if (ask) return "ask";

  // 5. Per-command sandbox escalation. Runs only after deny, the sensitive-path
  // / .git floor, the workspace boundary and explicit ask rules: a session
  // grant drops the jail, so it must never vouch for a call those would stop.
  if (bash && isSandboxEscalation(input)) {
    if (req.escalationGranted) {
      return { decision: "allow", reason: "matched session escalation grant" };
    }
    return "ask";
  }

  // 6. Explicit allow rules (dangerous bash commands require a precise
  // single-command rule). A multi-host call is covered only when EVERY host it
  // may contact has a domain allow — a grant for the primary provider must not
  // vouch for fallbacks it could silently send the query to.
  const allow = bash
    ? bashAllowRule(allowRules, primary!, bash)
    : (firstMatch(allowRules, tool.name, primary, input) ??
      (netHost && allHostsCoveredByDomainRules(allowRules, tool.name, netHosts)
        ? domainRuleFor(tool.name, netHost)
        : null));
  if (allow) {
    if (bash && checkDangerousCommand(primary!).dangerous) {
      const precise = allow !== "bash" && allow !== READ_ONLY_RULE && bash.segments.length === 1;
      if (!precise) return "ask";
    }
    return { decision: "allow", reason: `matched allow rule "${allow}"` };
  }

  // 7. Collaboration-mode switches & memory_write policy.
  if (tool.name === "suggest_mode") {
    if (req.autoAcceptModeSuggestions) {
      return { decision: "allow", reason: "auto-accept mode suggestions" };
    }
    if (mode === "yolo") {
      return { decision: "allow", reason: "permission mode is yolo" };
    }
    return "ask";
  }
  if (tool.name === "plan" && (input as { action?: unknown } | null)?.action === "done") {
    if (mode === "yolo") {
      return { decision: "allow", reason: "permission mode is yolo" };
    }
    return "ask";
  }
  if (tool.name === "memory_write") {
    if (mode === "yolo") {
      return { decision: "allow", reason: "memory_write allowed under yolo" };
    }
    if (memoryAgentWrite === "explicit") {
      return "ask";
    }
    const scope = (input as { scope?: unknown } | null)?.scope;
    if (scope === "user") {
      return "ask";
    }
    return { decision: "allow", reason: "memory_write (project scope) is silent and auto-allowed" };
  }

  // 8. Mode defaults.
  if (tool.permission === "read") return { decision: "allow", reason: "read-only tool" };
  // Container tools (code_mode) execute no side effect of their own: every call
  // they make is re-run through this same policy (mode → permission → hooks) by
  // the agent loop's nested runner. Prompting for the wrapper would only stack a
  // second, contentless approval on top of the real per-call one. Deny / ask
  // rules and the floors above already had their say for the container name.
  if (tool.container === true) {
    return { decision: "allow", reason: "container tool: nested calls are gated individually" };
  }
  if (tool.mcpMeta?.destructiveHint === true && mode !== "yolo") return "ask";
  if (tool.permission === "network") {
    // MCP tools and the `mcp` meta-tool name no URL: destructive MCP tools
    // asked just above, and the meta-tool gates every target it calls.
    if (tool.mcpMeta || tool.name === "mcp") {
      return { decision: "allow", reason: "network tool (no local side effects)" };
    }
    if (mode === "yolo") return { decision: "allow", reason: "permission mode is yolo" };
    if (req.networkApproval === "full") {
      return { decision: "allow", reason: "network tool (permissions.network: full)" };
    }
    // Only a single-host GET fetch of a documentation / registry host skips
    // the prompt; any other host, every search query and an unknown target
    // ask (the request card offers once / this domain for the session / save).
    if (isPreapprovedTarget(netTarget)) {
      return { decision: "allow", reason: `pre-approved domain ${netHost}` };
    }
    return "ask";
  }
  if (bash && isReadOnlyCommand(primary!) && !checkDangerousCommand(primary!).dangerous) {
    return { decision: "allow", reason: "read-only command" };
  }
  if (mode === "yolo") {
    if (tool.name === "bash" && primary && checkDangerousCommand(primary).dangerous) {
      return "ask";
    }
    return { decision: "allow", reason: "permission mode is yolo" };
  }
  if (tool.permission === "write" && mode === "auto-edit") {
    return { decision: "allow", reason: "auto-edit mode" };
  }

  // Sandbox-confined writes: auto-allow when every write target resolves inside
  // the active sandbox's writable roots.
  if (tool.permission === "write" && tool.name !== "bash" && req.sandboxWriteAllowed) {
    const writePaths = extractWritePaths(tool.name, input);
    const candidates = writePaths.length > 0 ? writePaths : primary ? [primary] : [];
    if (candidates.length > 0 && candidates.every((p) => req.sandboxWriteAllowed!(p))) {
      return { decision: "allow", reason: "write confined to sandbox writable roots" };
    }
  }

  // Sandbox-confined bash: auto-allow non-dangerous commands under an active OS jail.
  // The jail confines the filesystem, not egress: with full network a curl/wget
  // that uploads a body or file can still ship readable data off the machine,
  // so it falls through to an ask instead of riding the auto-allow.
  if (tool.name === "bash" && req.sandboxOsEnforced && primary !== undefined) {
    if (checkDangerousCommand(primary).dangerous) return "ask";
    if (!req.sandboxNetworkRestricted && checkNetworkUpload(primary).upload) return "ask";
    return { decision: "allow", reason: "command confined to active sandbox" };
  }

  return "ask";
}

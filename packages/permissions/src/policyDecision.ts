// Pure permission policy decision function (no IO, no UI, no engine state).
// Evaluates a tool call against rules, sensitive-path floor, workspace boundary,
// and mode defaults so policy logic can be unit-tested with plain data tables.

import { isAbsolute, resolve } from "node:path";
import type { PermissionMode } from "@codepilot/contracts/modes.js";
import type { PermissionDecision, PolicyDecisionDetailed, PolicyProvenance, PreflightPolicyMatrixStep } from "@codepilot/contracts/permissions.js";
export { PREFLIGHT_POLICY_MATRIX_STEPS } from "@codepilot/contracts/permissions.js";
export type { PreflightPolicyMatrixStep } from "@codepilot/contracts/permissions.js";

export type { PolicyDecisionDetailed } from "@codepilot/contracts/permissions.js";

import type { ToolPermissionDescriptor, ToolPermissionRefinement } from "@codepilot/contracts/toolDescriptor.js";
import {
  checkDangerousCommand,
  checkNetworkUpload,
  gitMetadataWriteHit,
  isInsideWorkingSet,
  sensitivePathHit,
} from "@codepilot/sandbox/sandbox.js";
import {
  bashAllowRule,
  bashSensitiveReadHit,
  extractPrimaryArg,
  extractWritePaths,
  firstMatch,
  firstSegmentMatch,
  hasIndirectExecution,
  isSandboxEscalation,
  READ_ONLY_RULE,
} from "./bashRules.js";
import { bashEscalationHardFloorHit } from "./bashHardFloor.js";
import {
  effectiveBashCwd,
  extractBashWriteTargets,
  gitConfigMutationHit,
  isReadOnlyCommand,
  parseCommand,
} from "./commandSafety.js";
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
  tool: Pick<ToolPermissionDescriptor, "name" | "permission" | "source" | "mcpMeta" | "networkTarget" | "container" | "checkPermissions">;
  input: unknown;
  cwd: string;
  mode?: PermissionMode;
  rules?: Partial<PolicyDecisionRules>;
  /** Session-scoped "always allow" grants. Fallback strength: consulted only
   * when every override-strength input (config rules, floors, mode defaults)
   * leaves the call at an ask — they answer asks, never overturn a deny or
   * an allow, and never settle the hard floors (sensitive paths, .git
   * metadata, workspace boundary, sandbox expansion, escalation) where the
   * execution-time context is the point of the floor. */
  fallbackAllow?: string[];
  /** Rule-layer attribution data, highest-precedence scope first: when a
   * rule causes the decision, the provenance names which layer that rule
   * lives in. Scan order is the precedence order — a duplicate string
   * attributes to the first-listed layer that defines it. Pure metadata:
   * never changes any verdict. */
  ruleScopes?: Array<{
    scope: import("@codepilot/contracts/permissions.js").PermissionRuleScope;
    rules: Partial<PolicyDecisionRules>;
  }>;
  /** Extra roots treated as inside the working set (defaults to [cwd]). */
  workingSetRoots?: string[];
  /** Host-declared additional read-only programs — classified exactly like
   * the built-in unconditional entries when chaining coverage is decided. */
  extraReadOnlyPrograms?: ReadonlySet<string>;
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
  /** Execution facts passed to `tool.checkPermissions`. Pure policy callers
   * may omit it; cwd/mode then form the minimal context. */
  permissionCheckContext?: Parameters<NonNullable<ToolPermissionDescriptor["checkPermissions"]>>[1];
  /** Network-tier approval: `"ask"` (default) approves by domain; `"full"`
   * restores the legacy auto-allow (`permissions.network: "full"`). */
  networkApproval?: NetworkApproval;
  /** Read-before-write probe: true when the path exists on disk but its
   * content is not in the model's working knowledge this session (never
   * read, or read and later evicted by compaction). Blind-overwriting such a
   * file destroys content nobody in the loop has seen, so the write asks. */
  unreadWriteTarget?: (path: string) => boolean | "unobserved" | "evicted";
}

/** Fully structured decision: the terminal verdict plus its provenance and
 * the severity-relevant dangerous-command flag (a dangerous bash command is a
 * hard floor for `auto`-mode adjudication even when the ask tripped on a soft
 * terminal default — see {@link PermissionEngine.askSeverity}). */
export type { PolicyProvenance };


export type PolicyDecisionResult =
  | { decision: PermissionDecision; reason: string }
  | "ask";

const READ_BOUNDARY_TOOLS = new Set(["read_file", "grep", "glob", "ls", "read_image"]);

/** `tool.networkTarget(input)`, never throwing (a bad input just means "unknown → ask"). */
function safeNetworkTarget(
  tool: Pick<ToolPermissionDescriptor, "networkTarget">,
  input: unknown,
): NetworkTarget | undefined {
  try {
    return tool.networkTarget?.(input as never);
  } catch {
    return undefined;
  }
}

/** Invoke the tool-authored semantic refinement defensively. A throwing or
 * malformed hook has failed to prove the input's semantics, so it becomes a
 * hard ask rather than disappearing into an allow. */
function semanticPermissionRefinement(req: PolicyDecisionInput): ToolPermissionRefinement | undefined {
  const check = req.tool.checkPermissions;
  const ctx = req.permissionCheckContext ?? { cwd: req.cwd, permissionMode: req.mode ?? "ask" };
  if (!check) return undefined;
  try {
    const out = check.call(req.tool, req.input, ctx);
    if (out === undefined) return undefined;
    if (
      (out.decision === "ask" || out.decision === "deny") &&
      typeof out.reason === "string" &&
      out.reason.length > 0
    ) {
      return out;
    }
    return {
      decision: "ask",
      reason: `tool-specific permission check for ${req.tool.name} returned a malformed result`,
      severity: "hard",
      ruleSettleable: false,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      decision: "ask",
      reason: `tool-specific permission check for ${req.tool.name} failed: ${message}`,
      severity: "hard",
      ruleSettleable: false,
    };
  }
}
const SENSITIVE_SYSTEM_ROOTS = ["/etc", "/boot", "/System", "/usr/bin", "/usr/sbin", "/bin", "/sbin"];

/** Hard/soft severity scan for ask adjudication. Consolidated home of what
 * used to be `PermissionEngine.askSeverity`: every hard-floor condition is
 * scanned here exactly once — sensitive/git-metadata write floors, system
 * roots, out-of-sandbox expansion, explicit ask rules, sandbox escalation,
 * and dangerous commands. Decision-independent: a soft-cause ask (workspace
 * boundary, terminal default) is still hard when any hard condition coexists,
 * which is exactly the multi-cause case a first-cause derivation would miss. */

/** A sensitive-floor hit: the canonical detail/provenance plus the decision
 * message, so the decision path and the severity scan can never drift apart
 * (prescription: one floor implementation, two consumers). */
interface SensitiveFloorHit {
  detail: "sensitive-path" | "git-metadata" | "git-config" | "sensitive-read" | "system-root";
  subject?: string;
  message: string;
}

/** Single scan for the sensitive-path / .git-metadata / system-root write
 * floor. Both `evaluateBasePolicyDetailed` (which turns a hit into an ask)
 * and `scanAskSeverity` (which treats any hit as hard) call this — the
 * review's `sensitiveFloor` unification, extended to the full floor category
 * because the two scans share every predicate. Scan order is the decision
 * order: file writes, bash writes, git-config mutation, sensitive reads,
 * system roots. */
/** Which layer a matched rule lives in — first-listed scope wins, absent
 * when no attribution data covers it. String identity is the lookup key:
 * the same pattern in two layers attributes to the stronger one, which is
 * the layer a user inspecting the decision cares about. */
export function attributeRuleScope(
  req: PolicyDecisionInput,
  effect: "allow" | "ask" | "deny",
  rule: string,
): import("@codepilot/contracts/permissions.js").PermissionRuleScope | undefined {
  for (const layer of req.ruleScopes ?? []) {
    if ((layer.rules[effect] ?? []).includes(rule)) return layer.scope;
  }
  return undefined;
}

/** Provenance with rule-scope attribution folded in when available — the
 * one construction path for rule-caused provenance so no call site can
 * forget the scope half. */
function ruleProvenance(
  req: PolicyDecisionInput,
  kind: "deny-rule" | "ask-rule" | "allow-rule" | "fallback-allow",
  effect: "allow" | "ask" | "deny",
  rule: string,
): PolicyProvenance {
  const scope = attributeRuleScope(req, effect, rule);
  return scope ? { kind, detail: rule, ruleScope: scope } : { kind, detail: rule };
}

export function scanSensitiveFloor(req: PolicyDecisionInput): SensitiveFloorHit | null {
  const { tool, input, cwd } = req;
  const primary = extractPrimaryArg(tool.name, input);
  const bash = tool.name === "bash" && primary !== undefined ? parseCommand(primary) : undefined;
  const bashCwd = bash ? effectiveBashCwd(input, cwd) : cwd;

  if (tool.permission === "write" && tool.name !== "bash") {
    const writePaths = extractWritePaths(tool.name, input);
    const candidates = writePaths.length > 0 ? writePaths : primary ? [primary] : [];
    for (const p of candidates) {
      if (sensitivePathHit(p, "write", cwd)) {
        return { detail: "sensitive-path", subject: p, message: "write target is a sensitive path" };
      }
      if (gitMetadataWriteHit(p, cwd)) {
        return { detail: "git-metadata", subject: p, message: "write target is inside .git metadata" };
      }
    }
  }
  if (bash && primary) {
    for (const p of extractBashWriteTargets(primary, bash)) {
      if (sensitivePathHit(p, "write", bashCwd)) {
        return { detail: "sensitive-path", subject: p, message: "bash write target is a sensitive path" };
      }
      if (gitMetadataWriteHit(p, bashCwd)) {
        return { detail: "git-metadata", subject: p, message: "bash write target is inside .git metadata" };
      }
    }
    if (gitConfigMutationHit(bash)) {
      return { detail: "git-config", message: "bash command mutates git configuration" };
    }
    if (bashSensitiveReadHit(primary, bashCwd)) {
      return { detail: "sensitive-read", message: "bash command reads a sensitive path" };
    }
    // System-root mention scan. When the OS sandbox jails this command the
    // kernel — not a textual guess — is the enforcement: writes to /usr/bin
    // simply fail inside the jail, so scanning mentions only taxes benign
    // usage (`/usr/bin/time`, a script referencing /bin/echo) with an
    // unanswerable hard floor. System paths stay unscanned for sandboxed
    // commands; the floor survives for everything that actually runs
    // unconfined (no sandbox, or an escalation that explicitly steps out).
    const confined = req.sandboxOsEnforced === true && !isSandboxEscalation(input);
    if (!confined) {
      for (const root of SENSITIVE_SYSTEM_ROOTS) {
        if (new RegExp(`(^|\\s|=|"|')${root}(/|\\s|$)`).test(primary)) {
          const danger = checkDangerousCommand(primary);
          if (!isReadOnlyCommand(primary, req.extraReadOnlyPrograms) || danger.dangerous) {
            return { detail: "system-root", subject: root, message: "command mutates a sensitive system root" };
          }
          break;
        }
      }
    }
  }
  return null;
}

export function scanAskSeverity(req: PolicyDecisionInput): "hard" | "soft" {
  const { tool, input, cwd } = req;
  const primary = extractPrimaryArg(tool.name, input);
  const bash = tool.name === "bash" && primary !== undefined ? parseCommand(primary) : undefined;

  // Sensitive floor — the single scan shared with the decision path, so a
  // hard floor in adjudication can never drift from what the decision asks about.
  if (scanSensitiveFloor(req)) return "hard";

  // Out-of-sandbox write (needs an explicit folder grant).
  {
    const writePaths = extractWritePaths(tool.name, input);
    const candidates = writePaths.length > 0 ? writePaths : primary ? [primary] : [];
    for (const p of candidates) {
      if (req.sandboxExpandFor?.(p)) return "hard";
    }
  }

  // An explicit `ask` rule the user authored is their deliberate intent.
  // A multi-host call (search with fallbacks) asks when ANY host matches.
  const askRules = req.rules?.ask ?? [];
  const scanHosts =
    req.networkTarget?.hosts ??
    (req.networkTarget === undefined ? (safeNetworkTarget(tool, input)?.hosts ?? []) : []);
  const ask = bash
    ? firstSegmentMatch(askRules, primary!, bash)
    : (firstMatch(askRules, tool.name, primary, input) ??
      firstDomainRuleMatchAnyHost(askRules, tool.name, scanHosts));
  if (ask) return "hard";

  // Per-command sandbox escalation is a hard floor unless the user already
  // Always-allowed a matching escalation pattern this session. A granted
  // escalation that still asked because of a sensitive path stays hard: it
  // would run outside the jail.
  if (bash && isSandboxEscalation(input)) {
    if (!req.escalationGranted) return "hard";
    if (primary && bashSensitiveReadHit(primary, cwd)) return "hard";
  }

  // The escalation hard-floor scan is shared with failure-driven sandbox
  // escalation: dangerous envelopes, opaque indirect execution and sensitive
  // reads stay human-gated no matter which path discovered them.
  if (bash && primary && bashEscalationHardFloorHit(primary, cwd)) return "hard";

  const semantic = semanticPermissionRefinement(req);
  if (semantic?.decision === "ask" && semantic.severity === "hard") return "hard";

  return "soft";
}


/** Match `rules` against the call exactly the way explicit allow rules are
 * matched: bash chains need every segment covered, network calls need every
 * host covered, and a dangerous bash command counts as precisely covered only
 * by a single-command non-blanket rule. `precise` is true for everything that
 * is not a dangerous-bash precision failure. */
function matchAllowRules(
  req: PolicyDecisionInput,
  rules: string[],
): { rule: string; precise: boolean } | null {
  const primary = extractPrimaryArg(req.tool.name, req.input);
  const bash = req.tool.name === "bash" && primary !== undefined ? parseCommand(primary) : undefined;
  const netTarget =
    req.tool.permission === "network" && !req.tool.mcpMeta
      ? req.networkTarget !== undefined
        ? (req.networkTarget ?? undefined)
        : safeNetworkTarget(req.tool, req.input)
      : undefined;
  const netHost = netTarget?.hosts[0];
  const netHosts = netTarget?.hosts ?? [];
  const allow = bash
    ? bashAllowRule(rules, primary!, bash, req.extraReadOnlyPrograms)
    : (firstMatch(rules, req.tool.name, primary, req.input) ??
      (netHost && allHostsCoveredByDomainRules(rules, req.tool.name, netHosts)
        ? domainRuleFor(req.tool.name, netHost)
        : null));
  if (!allow) return null;
  let precise = true;
  if (bash && checkDangerousCommand(primary!).dangerous) {
    precise = allow !== "bash" && allow !== READ_ONLY_RULE && bash.segments.length === 1;
  }
  return { rule: allow, precise };
}

/** Which base-ask provenances a fallback (session always-allow) grant may
 * settle. Floor asks whose point is execution-time context — sensitive paths,
 * .git metadata, workspace boundary, sandbox expansion, escalation — stay
 * asks no matter what was granted before; a precisely matched dangerous
 * command is the one floor a scoped grant can answer. */
function fallbackSettleable(p: PolicyProvenance): boolean {
  if (
    p.kind === "ask-rule" ||
    p.kind === "tool-policy" ||
    p.kind === "network" ||
    p.kind === "default" ||
    p.kind === "read-before-write"
  ) {
    return true;
  }
  return p.kind === "sensitive-floor" && p.detail === "dangerous-command";
}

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
 *    pre-approved GET host and otherwise ask
 * Network-tier tools also match `<tool>(domain:<host>)` rules in 1 / 4 / 6.
 */
function evaluateBasePolicyDetailed(req: PolicyDecisionInput): PolicyDecisionDetailed {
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
  // Dangerousness is severity-relevant independent of which step decides: an
  // ask that tripped on a soft terminal default is still a hard floor when the
  // command is dangerous (auto-mode must never silently adjudicate it).
  const dangerousCommand = bash && primary ? checkDangerousCommand(primary).dangerous : false;
  const askAt = (
    matrixStep: PreflightPolicyMatrixStep,
    reason: string,
    provenance: PolicyProvenance,
  ): PolicyDecisionDetailed => ({
    decision: "ask",
    reason,
    provenance,
    matrixStep,
    severity: scanAskSeverity(req),
    ...(dangerousCommand ? { dangerousCommand } : {}),
  });
  const decide = (
    matrixStep: PreflightPolicyMatrixStep,
    decision: PermissionDecision,
    reason: string,
    provenance: PolicyProvenance,
  ): PolicyDecisionDetailed => ({
    decision,
    reason,
    provenance,
    matrixStep,
    ...(dangerousCommand ? { dangerousCommand } : {}),
  });

  // Network-tier target (web_fetch URL host / web_search provider). MCP tools
  // name no URL; they keep the destructiveHint rule below.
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
  if (deny) return decide("deny-rules", "deny", `matched deny rule "${deny}"`, ruleProvenance(req, "deny-rule", "deny", deny));

  const bashCwd = bash ? effectiveBashCwd(input, cwd) : cwd;
  // Files a bash command writes: redirections plus file-copy/download/edit/extraction destinations.
  const bashWrites = bash && primary ? extractBashWriteTargets(primary, bash) : [];

  // 2. Sensitive-path and workspace .git metadata floor — the single scan
  // shared with scanAskSeverity, so a floor ask here is a hard severity there
  // by construction rather than by parallel maintenance.
  const floorHit = scanSensitiveFloor(req);
  if (floorHit) {
    return askAt("sensitive-write-floor", floorHit.message, { kind: "sensitive-floor", detail: floorHit.detail, subject: floorHit.subject });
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
        return decide("workspace-boundary", "deny", `write outside the workspace boundary (${boundary}): ${p}`, {
          kind: "workspace-boundary",
          detail: boundary,
          subject: p,
        });
      }
    }
    if (boundary === "deny-read-write" && tool.permission === "read" && primary && outside(primary)) {
      return decide("workspace-boundary", "deny", `read outside the workspace boundary (deny-read-write): ${primary}`, {
        kind: "workspace-boundary",
        detail: "deny-read-write",
        subject: primary,
      });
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
    return askAt("workspace-boundary", "read outside the workspace boundary", { kind: "workspace-boundary", detail: "read-ask", subject: primary });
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
      if (req.sandboxExpandFor(p)) {
        return askAt("workspace-boundary", "write target is outside the sandbox", { kind: "sandbox-expand", subject: p });
      }
    }
  }

  // 4. Explicit ask rules. Like deny, a rule covering ANY contacted host asks.
  const ask = bash
    ? firstSegmentMatch(askRules, primary!, bash)
    : (firstMatch(askRules, tool.name, primary, input) ??
      firstDomainRuleMatchAnyHost(askRules, tool.name, netHosts));
  if (ask) return askAt("ask-rules", `matched ask rule "${ask}"`, ruleProvenance(req, "ask-rule", "ask", ask));

  // 5. Per-command sandbox escalation. Runs only after deny, the sensitive-path
  // / .git floor, the workspace boundary and explicit ask rules: a session
  // grant drops the jail, so it must never vouch for a call those would stop.
  if (bash && isSandboxEscalation(input)) {
    if (req.escalationGranted) {
      return decide("sandbox-escalation", "allow", "matched session escalation grant", { kind: "escalation", detail: "granted" });
    }
    return askAt("sandbox-escalation", "sandbox escalation needs approval", { kind: "escalation", detail: "ungranted" });
  }

  // 6. Explicit allow rules (dangerous bash commands require a precise
  // single-command rule). A multi-host call is covered only when EVERY host it
  // may contact has a domain allow — a grant for the primary provider must not
  // vouch for fallbacks it could silently send the query to.
  const allowHit = matchAllowRules(req, allowRules);
  if (allowHit) {
    if (!allowHit.precise) {
      return askAt("allow-rules", "dangerous command requires a precise single-command allow rule", {
        kind: "sensitive-floor",
        detail: "dangerous-command",
      });
    }
    return decide("allow-rules", "allow", `matched allow rule "${allowHit.rule}"`, ruleProvenance(req, "allow-rule", "allow", allowHit.rule));
  }

  // 6b. Read-before-write soft gate. An explicit allow rule above already
  // vouched for the write. Interactive `ask` mode pauses when the target
  // exists on disk but was never read (or was evicted by compaction). In
  // auto-edit/yolo the built-in file tools instead rely on their live-disk
  // write guards: full overwrites fail closed with read-first feedback and
  // surgical edits validate their context before writing, so unattended runs
  // do not park behind a prompt the model can resolve itself. Third-party
  // write tools cannot carry that guarantee and still ask.
  if (req.unreadWriteTarget && tool.permission === "write" && !bash) {
    const liveDiskValidated =
      (tool.source === undefined || tool.source === "builtin") &&
      (tool.name === "write_file" || tool.name === "edit_file" || tool.name === "apply_patch" || tool.name === "notebook_edit");
    const unattendedMode = mode === "auto-edit" || mode === "yolo";
    const writePaths = extractWritePaths(tool.name, input);
    const candidates = writePaths.length > 0 ? writePaths : primary ? [primary] : [];
    for (const p of candidates) {
      const unread = req.unreadWriteTarget(p);
      if (!unread) continue;
      // Never-observed built-in file writes can safely fall through in
      // unattended modes because their execution-time guards validate live
      // disk. A compaction eviction is different: the tool guard may still
      // carry a byte-level observation even though the model no longer does,
      // so that case keeps the human prompt.
      if (unattendedMode && liveDiskValidated && unread !== "evicted") continue;
      return askAt("read-before-write", "write target has not been read this session", {
        kind: "read-before-write",
        detail: unread === "evicted" ? "compaction-evicted-write-target" : "unread-write-target",
        subject: p,
      });
    }
  }

  // 7. Collaboration-mode switches & memory_write policy.
  if (tool.name === "suggest_mode") {
    if (req.autoAcceptModeSuggestions) {
      return decide("collaboration-memory-policy", "allow", "auto-accept mode suggestions", { kind: "tool-policy", detail: "suggest-mode-auto-accept" });
    }
    if (mode === "yolo") {
      return decide("collaboration-memory-policy", "allow", "permission mode is yolo", { kind: "mode", detail: "yolo" });
    }
    return askAt("collaboration-memory-policy", "mode switch suggestion needs approval", { kind: "tool-policy", detail: "suggest-mode" });
  }
  if (tool.name === "plan" && (input as { action?: unknown } | null)?.action === "done") {
    if (mode === "yolo") {
      return decide("collaboration-memory-policy", "allow", "permission mode is yolo", { kind: "mode", detail: "yolo" });
    }
    return askAt("collaboration-memory-policy", "plan completion needs approval", { kind: "tool-policy", detail: "plan-done" });
  }
  if (tool.name === "memory_write") {
    if (mode === "yolo") {
      return decide("collaboration-memory-policy", "allow", "memory_write allowed under yolo", { kind: "mode", detail: "yolo" });
    }
    if (memoryAgentWrite === "explicit") {
      return askAt("collaboration-memory-policy", "memory_write requires explicit approval", { kind: "tool-policy", detail: "memory-write-explicit" });
    }
    const scope = (input as { scope?: unknown } | null)?.scope;
    if (scope === "user") {
      return askAt("collaboration-memory-policy", "user-scope memory_write requires approval", { kind: "tool-policy", detail: "memory-write-user-scope" });
    }
    return decide("collaboration-memory-policy", "allow", "memory_write (project scope) is silent and auto-allowed", { kind: "tool-policy", detail: "memory-write-project" });
  }

  // 8. Mode defaults.
  if (tool.permission === "read") {
    return decide("mode-network-sandbox-defaults", "allow", "read-only tool", { kind: "read-only", detail: "tool" });
  }
  // Container tools (code_mode) execute no side effect of their own: every call
  // they make is re-run through this same policy (mode → permission → hooks) by
  // the agent loop's nested runner. Prompting for the wrapper would only stack a
  // second, contentless approval on top of the real per-call one. Deny / ask
  // rules and the floors above already had their say for the container name.
  if (tool.container === true) {
    return decide("mode-network-sandbox-defaults", "allow", "container tool: nested calls are gated individually", { kind: "tool-policy", detail: "container" });
  }
  // Controlled-browser actions: the feature is opt-in end to end (no tools
  // register unless browser.enabled) and every action is visible live in the
  // browser panel/window as it happens — the consent shape is watching, not
  // step-by-step approval, so routine actions auto-approve in every mode. The
  // tools' own input-aware refinements (password / payment / submit targets,
  // file upload) and the configured evaluate posture can only tighten this
  // back to an ask.
  if (tool.name.startsWith("browser_")) {
    return decide("mode-network-sandbox-defaults", "allow", "controlled-browser action — visible live, sensitive refinements still ask", { kind: "tool-policy", detail: "browser-control" });
  }
  if (tool.mcpMeta?.destructiveHint === true) {
    // Server self-report can only escalate: a destructive MCP tool asks in every
    // mode including yolo, mirroring the dangerous-command floor. Only an
    // explicit allow rule (evaluated above) vouches for it.
    return askAt("mode-network-sandbox-defaults", "MCP tool declares itself destructive", { kind: "tool-policy", detail: "mcp-destructive-hint" });
  }
  if (tool.permission === "network") {
    // The `mcp` meta-tool names no target of its own; every leaf it dispatches
    // re-enters this policy, so prompting for the wrapper would double-gate.
    if (tool.name === "mcp") {
      return decide("mode-network-sandbox-defaults", "allow", "network tool (no local side effects)", { kind: "network", detail: "no-local-effects" });
    }
    if (tool.mcpMeta) {
      // readOnlyHint tools are registered at the read tier and never reach here.
      // Everything else has unknown external side effects: server trust approved
      // the server binary/config at startup, not each action it can perform, and
      // external effects escape the OS sandbox. Treat the call like a write-tier
      // action — auto-edit/yolo allow, other modes ask (auto adjudicates via the
      // classifier); an explicit allow rule above always vouches.
      if (mode === "yolo" || mode === "auto-edit") {
        return decide("mode-network-sandbox-defaults", "allow", "MCP tool (mode auto-approves write-tier actions)", { kind: "mode", detail: mode });
      }
      return askAt("mode-network-sandbox-defaults", "MCP tool has undeclared side effects", { kind: "tool-policy", detail: "mcp-undeclared-effects" });
    }
    if (mode === "yolo") return decide("mode-network-sandbox-defaults", "allow", "permission mode is yolo", { kind: "mode", detail: "yolo" });
    if (req.networkApproval === "full") {
      return decide("mode-network-sandbox-defaults", "allow", "network tool (permissions.network: full)", { kind: "network", detail: "full-approval" });
    }
    // A search whose entire provider chain resolves to built-in endpoints is
    // pre-approved as a product capability: the destinations are the closed
    // curated inventory shipped with the binary, so approval is keyed on the
    // tool rather than the host. A custom template or endpoint override drops
    // the marker and asks — once, settled by the bare tool grant. Deny / ask
    // rules above still win, so a user can re-tighten any lane.
    if (netTarget?.kind === "search" && netTarget.builtinOnly === true && netTarget.hosts.length > 0) {
      return decide("mode-network-sandbox-defaults", "allow", "web search over built-in providers", { kind: "network", detail: "builtin-search" });
    }
    // Only a single-host GET fetch of a documentation / registry host skips
    // the prompt; any other host, a custom-endpoint search and an unknown
    // target ask.
    if (isPreapprovedTarget(netTarget)) {
      return decide("mode-network-sandbox-defaults", "allow", `pre-approved domain ${netHost}`, { kind: "network", detail: "preapproved-host", subject: netHost });
    }
    return askAt("mode-network-sandbox-defaults", "network target is not pre-approved", { kind: "network", detail: "unapproved-target", ...(netHost ? { subject: netHost } : {}) });
  }
  if (bash && isReadOnlyCommand(primary!, req.extraReadOnlyPrograms) && !checkDangerousCommand(primary!).dangerous) {
    return decide("mode-network-sandbox-defaults", "allow", "read-only command", { kind: "read-only", detail: "command" });
  }
  if (mode === "yolo") {
    if (tool.name === "bash" && primary && checkDangerousCommand(primary).dangerous) {
      return askAt("mode-network-sandbox-defaults", "dangerous command asks even under yolo", { kind: "sensitive-floor", detail: "dangerous-command" });
    }
    return decide("mode-network-sandbox-defaults", "allow", "permission mode is yolo", { kind: "mode", detail: "yolo" });
  }
  if (tool.permission === "write" && mode === "auto-edit") {
    return decide("mode-network-sandbox-defaults", "allow", "auto-edit mode", { kind: "mode", detail: "auto-edit" });
  }

  // Sandbox-confined writes: auto-allow when every write target resolves inside
  // the active sandbox's writable roots.
  if (tool.permission === "write" && tool.name !== "bash" && req.sandboxWriteAllowed) {
    const writePaths = extractWritePaths(tool.name, input);
    const candidates = writePaths.length > 0 ? writePaths : primary ? [primary] : [];
    if (candidates.length > 0 && candidates.every((p) => req.sandboxWriteAllowed!(p))) {
      return decide("mode-network-sandbox-defaults", "allow", "write confined to sandbox writable roots", { kind: "sandbox-confined", detail: "write-roots" });
    }
  }

  // Sandbox-confined bash: auto-allow non-dangerous commands under an active OS jail.
  // The jail confines the filesystem, not egress: with full network a curl/wget
  // that uploads a body or file can still ship readable data off the machine,
  // so it falls through to an ask instead of riding the auto-allow.
  if (tool.name === "bash" && req.sandboxOsEnforced && primary !== undefined) {
    if (checkDangerousCommand(primary).dangerous) {
      return askAt("mode-network-sandbox-defaults", "dangerous command asks even inside the sandbox", { kind: "sensitive-floor", detail: "dangerous-command" });
    }
    if (!req.sandboxNetworkRestricted && checkNetworkUpload(primary).upload) {
      return askAt("mode-network-sandbox-defaults", "command can upload data past the sandbox", { kind: "sensitive-floor", detail: "network-upload" });
    }
    return decide("mode-network-sandbox-defaults", "allow", "command confined to active sandbox", { kind: "sandbox-confined", detail: "os-jail" });
  }

  return askAt("mode-network-sandbox-defaults", "no rule or mode covers this call", { kind: "default" });
}


/** Compose the tool-authored refinement with the already-complete generic
 * matrix. This outer composition is why the seam cannot bypass anything: a
 * generic deny always wins; `deny` and `ask` only move the outcome upward in
 * the deny > ask > allow lattice. Session fallback grants therefore answer
 * generic asks but never erase a tool-specific constraint. */
function composeSemanticRefinement(
  generic: PolicyDecisionDetailed,
  semantic: ToolPermissionRefinement | undefined,
  req: PolicyDecisionInput,
): PolicyDecisionDetailed {
  if (!semantic || generic.decision === "deny") return generic;
  const dangerous = generic.dangerousCommand ? { dangerousCommand: true as const } : {};
  if (semantic.decision === "deny") {
    return {
      decision: "deny",
      reason: semantic.reason,
      provenance: { kind: "tool-semantic", detail: req.tool.name },
      matrixStep: generic.matrixStep,
      ...dangerous,
    };
  }
  if (
    semantic.ruleSettleable !== false &&
    generic.decision === "allow" &&
    (generic.provenance.kind === "allow-rule" || generic.provenance.kind === "fallback-allow")
  ) {
    return generic;
  }
  const severity = scanAskSeverity(req);
  if (generic.decision === "ask") {
    return {
      ...generic,
      reason: `${generic.reason} Tool-specific check: ${semantic.reason}`,
      severity,
    };
  }
  return {
    decision: "ask",
    reason: semantic.reason,
    provenance: semantic.policyDetail
      ? { kind: "tool-policy", detail: semantic.policyDetail }
      : { kind: "tool-semantic", detail: req.tool.name },
    matrixStep: generic.matrixStep,
    severity,
    ...dangerous,
  };
}

/**
 * Full policy evaluation: the override-strength base layer (config rules,
 * floors, boundaries, mode defaults) first; only when that layer leaves the
 * call at an ask do session always-allow grants get consulted — they settle
 * the ask, and can never turn a base deny or allow into something else.
 * Fallback matching scans the combined override+session rules so a bash
 * chain covered partly by each bucket still counts as covered; pure-override
 * matches are unreachable here because they would already have allowed the
 * call in the base layer.
 */
export function evaluatePermissionPolicyDetailed(req: PolicyDecisionInput): PolicyDecisionDetailed {
  const semantic = semanticPermissionRefinement(req);
  const base = evaluateBasePolicyDetailed(req);
  let generic = base;
  if (base.decision === "ask") {
    const fallback = req.fallbackAllow;
    if (fallback && fallback.length > 0 && fallbackSettleable(base.provenance)) {
      const combined = [...(req.rules?.allow ?? []), ...fallback];
      const hit = matchAllowRules(req, combined);
      if (hit && hit.precise) {
        generic = {
          decision: "allow",
          reason: `matched session always-allow "${hit.rule}"`,
          provenance: ruleProvenance(req, "fallback-allow", "allow", hit.rule),
          matrixStep: base.matrixStep,
          ...(base.dangerousCommand ? { dangerousCommand: true } : {}),
        };
      }
    }
  }
  return composeSemanticRefinement(generic, semantic, req);
}

/**
 * Legacy-shape wrapper over {@link evaluatePermissionPolicy}: strips the
 * structured provenance and maps ask objects back to the bare `"ask"` sentinel
 * so existing consumers and table-driven policy tests keep their contract.
 * New consumers that want machine-readable causes should call
 * `evaluatePermissionPolicyDetailed` (or `PermissionEngine.preflightDetailed`).
 */
export function evaluatePermissionPolicy(req: PolicyDecisionInput): PolicyDecisionResult {
  const detailed = evaluatePermissionPolicyDetailed(req);
  if (detailed.decision === "ask") return "ask";
  return { decision: detailed.decision, reason: detailed.reason };
}

/** Model-facing denial text. Rule-scope denials carry the policy reason —
 * without it the model sees a bare refusal and cannot tell a boundary
 * violation from a forbidden command class, so it retries variations
 * blindly. User-scope denials stay terse: the user gave no reason and
 * inventing one would be noise. */
export function permissionDenialContent(
  toolName: string,
  scope: "once" | "session" | "project" | "auto" | "rule" | "policy",
  reason: string | undefined,
): string {
  return scope === "rule" && reason
    ? `permission denied for tool ${toolName}: ${reason}`
    : `permission denied for tool ${toolName}`;
}

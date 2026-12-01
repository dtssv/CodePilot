// Permission rules: allow/deny/ask a tool call.
// Syntax: "read_file"; "mcp__github__*" (wildcard); "bash(npm test *)" (glob);
// "bash(/^git status/)" (regex on primary arg).
// Evaluation (first match wins): deny → ask → allow → mode defaults →
// dangerous-command scan → ask.

import { resolve } from "node:path";
import type {
  CodepilotConfig,
  PermissionMode,
  PermissionRequest,
  PermissionDecision,
  WebSearchConfig,
} from "../types.js";
import type { ToolDef } from "../tools/types.js";
import {
  checkDangerousCommand,
  checkNetworkUpload,
  assertPathAllowed,
  detectSandboxBackend,
  isWriteOutsideSandbox,
  sensitivePathHit,
  gitMetadataWriteHit,
  writableRootForTarget,
  type ResolvedSandbox,
} from "../sandbox/sandbox.js";
import {
  effectiveBashCwd,
  extractBashWriteTargets,
  gitConfigMutationHit,
  isReadOnlyCommand,
  parseCommand,
} from "./commandSafety.js";
import {
  bashSensitiveReadHit,
  suggestBashRule,
  isSandboxEscalation,
  extractPrimaryArg,
  extractWritePaths,
  firstSegmentMatch,
  bashAllowRule,
  firstMatch,
  describeReason,
} from "./bashRules.js";
import { evaluatePermissionPolicy } from "./policyDecision.js";
import {
  domainRuleFor,
  firstDomainRuleMatchAnyHost,
  resolveNetworkApproval,
  type NetworkApproval,
  type NetworkTarget,
} from "./networkDomains.js";

export interface PermissionCheckResult {
  decision: PermissionDecision;
  reason: string;
}

export type RuleEffect = "allow" | "ask" | "deny";

/** Process-wide source of {@link PermissionEngine.policyVersion} values, so two
 * engines never report the same version and a cache keyed on it cannot mix
 * results produced under different engines' policies. */
let policyVersionCounter = 0;
function nextPolicyVersion(): number {
  return ++policyVersionCounter;
}

/** The three rule lists the engine evaluates. A narrower shape than
 * {@link PermissionRules} (which also carries the boundary policy + working
 * directories) so these always-present buckets don't drag the policy fields in. */
export interface RuleBuckets {
  allow: string[];
  ask: string[];
  deny: string[];
}

export class PermissionEngine {
  private mode: PermissionMode;
  private configRules: RuleBuckets;
 /** Rules added at runtime via "always" decisions. Never persisted implicitly. */
  private sessionRules: RuleBuckets;
 /**
  * Session grants that cover `escalate_sandbox` bash calls. Separate from
  * {@link sessionRules}.allow so a normal `bash(npm *)` allow (or yolo) never
  * silently drops the jail — only an explicit "Always allow" on an escalation
  * prompt can match here.
  */
  private sessionEscalationAllows: string[] = [];
 /** Active sandbox policy + cwd. Used for in-root write auto-allow and for
 * detecting out-of-root writes that need a sandbox-expand prompt.
 * `osEnforced` is true only when an OS backend actually jails bash. */
  private sandbox?: { policy: ResolvedSandbox; cwd: string; osEnforced: boolean };
 /** `auto`-mode classifier denial tracking. A misfiring classifier must be able
  * to hand control back to the human: once the consecutive or total denial cap
  * is crossed, {@link classifierShouldDefer} returns true and the caller prompts
  * instead of trusting the classifier. */
  private classifierConsecutiveDenials = 0;
  private classifierTotalDenials = 0;
  private readonly autoMaxConsecutiveDenials: number;
  private readonly autoMaxTotalDenials: number;
 /** When true, persisted (config / project) allow rules are IGNORED during
  * matching — only deny / ask rules and the hard floors apply. Set for a
  * high-risk model so a broad allow a human saved for everyday work cannot
  * silently vouch for a destructive call the risky model issues. Session
  * "always" allows are additionally dropped when `alsoDropSessionAllows`. */
  private ignorePersistedAllows = false;
  private alsoDropSessionAllows = false;
 /** Boundary policy for paths outside the working set + the extra working
  * directories configured for it. The working set the policy tests is cwd ∪
  * these dirs ∪ sandbox writable roots ∪ delivery roots. */
  private workspaceBoundary: "ask" | "deny-write" | "deny-read-write" = "ask";
  /** Outside-workspace reads on file read tools. Default ask. */
  private workspaceBoundaryRead: "allow" | "ask" = "ask";
  private additionalWorkingDirs: string[] = [];
 /** Delivery roots the session has granted (session.ts owns the list). The
  * engine keeps a copy so the boundary check counts them as in-set. */
  private deliveryRoots: string[] = [];
  /** Interactive memory write policy. Default `"explicit"`. */
  private memoryAgentWrite: "explicit" | "free";
  /** Backing field of {@link policyVersion}. */
  private policyRevision = nextPolicyVersion();
  /** Network-tier approval: `permissions.network`, else `"full"` only when the
   * user explicitly configured full sandbox egress, else `"ask"` (by domain). */
  private networkApproval: NetworkApproval;
  /** Search config, so a `web_search` target is the provider this session uses. */
  private webSearchConfig?: WebSearchConfig;

  constructor(
    config: Pick<
      CodepilotConfig,
      | "permissionMode"
      | "autoApprove"
      | "permissions"
      | "permissionAuto"
      | "memory"
      | "sandbox"
      | "webSearch"
    > = {},
  ) {
    this.mode = config.permissionMode ?? "ask";
    this.networkApproval = resolveNetworkApproval(config);
    this.webSearchConfig = config.webSearch;
    this.memoryAgentWrite = config.memory?.agentWrite === "free" ? "free" : "explicit";
    this.configRules = {
      allow: [...(config.permissions?.allow ?? []), ...(config.autoApprove ?? [])],
      ask: [...(config.permissions?.ask ?? [])],
      deny: [...(config.permissions?.deny ?? [])],
    };
    this.sessionRules = { allow: [], ask: [], deny: [] };
    this.autoMaxConsecutiveDenials = config.permissionAuto?.maxConsecutiveDenials ?? 3;
    this.autoMaxTotalDenials = config.permissionAuto?.maxTotalDenials ?? 10;
    this.workspaceBoundary = config.permissions?.workspaceBoundary ?? "ask";
    this.workspaceBoundaryRead = config.permissions?.workspaceBoundaryRead ?? "ask";
    this.additionalWorkingDirs = [...(config.permissions?.additionalWorkingDirectories ?? [])];
  }

  /**
   * Changes whenever anything {@link preflight} depends on changes: config /
   * session / escalation rules, permission mode, workspace boundary, working
   * set, sandbox, mode-suggestion auto-accept and the high-risk-model allow
   * stripping (re-applied on every model switch). Monotonic and unique across
   * engines. Anything that replays a result obtained under an earlier allow
   * (the agent's dedup cache) must key on it, so a tightened policy is never
   * bypassed by a replay.
   */
  get policyVersion(): number {
    return this.policyRevision;
  }

  private bumpPolicyVersion(): void {
    this.policyRevision = nextPolicyVersion();
  }

  /** True when the `auto` classifier has denied enough that we should stop
   * trusting it and prompt the human instead. Checked before consulting the
   * classifier for a soft ask. */
  classifierShouldDefer(): boolean {
    if (this.classifierConsecutiveDenials >= this.autoMaxConsecutiveDenials) return true;
    if (this.autoMaxTotalDenials > 0 && this.classifierTotalDenials >= this.autoMaxTotalDenials) {
      return true;
    }
    return false;
  }

  /** Record a classifier verdict for denial tracking. A deny advances both the
   * consecutive and total counters; any non-deny (allow / uncertain / a human
   * override) resets the consecutive streak. */
  recordClassifierVerdict(denied: boolean): void {
    if (denied) {
      this.classifierConsecutiveDenials += 1;
      this.classifierTotalDenials += 1;
    } else {
      this.classifierConsecutiveDenials = 0;
    }
  }

  /** Test/introspection: current classifier denial counters. */
  classifierDenialState(): { consecutive: number; total: number } {
    return {
      consecutive: this.classifierConsecutiveDenials,
      total: this.classifierTotalDenials,
    };
  }

 /**
 * Wire the active sandbox policy. Always kept when mode ≠ off so file tools
 * can offer to expand `writablePaths`. Bash auto-allow requires `osEnforced`
 * (an OS backend is actually jailing the shell).
 */
  setSandbox(
    policy: ResolvedSandbox | undefined,
    cwd: string,
    opts?: { osEnforced?: boolean },
  ): void {
    this.bumpPolicyVersion();
    if (!policy || policy.mode === "off") {
      this.sandbox = undefined;
      return;
    }
    const osEnforced =
      opts?.osEnforced ?? detectSandboxBackend() !== "none";
    this.sandbox = { policy, cwd, osEnforced };
  }

  /** Update the delivery roots the engine counts as in-boundary (session owns
   * the authoritative list; this is a mirror for the boundary check). */
  setDeliveryRoots(roots: readonly string[]): void {
    this.deliveryRoots = [...roots];
    this.bumpPolicyVersion();
  }

  /** Add an extra working directory to the in-boundary set (e.g. a user "allow
   * this directory" grant). Idempotent. */
  addWorkingDirectory(dir: string): void {
    const d = resolve(dir);
    if (!this.additionalWorkingDirs.some((x) => resolve(x) === d)) {
      this.additionalWorkingDirs.push(d);
      this.bumpPolicyVersion();
    }
  }

  /** The in-boundary roots the `workspaceBoundary` policy tests against (besides
   * cwd): extra working dirs + sandbox writable roots + delivery roots. */
  private workingSetRoots(): string[] {
    const roots: string[] = [...this.additionalWorkingDirs, ...this.deliveryRoots];
    if (this.sandbox?.policy.writableRoots) roots.push(...this.sandbox.policy.writableRoots);
    return roots;
  }

  /** Current workspace-boundary policy (introspection / tests). */
  getWorkspaceBoundary(): "ask" | "deny-write" | "deny-read-write" {
    return this.workspaceBoundary;
  }

  setWorkspaceBoundary(policy: "ask" | "deny-write" | "deny-read-write"): void {
    if (this.workspaceBoundary !== policy) this.bumpPolicyVersion();
    this.workspaceBoundary = policy;
  }

  getWorkspaceBoundaryRead(): "allow" | "ask" {
    return this.workspaceBoundaryRead;
  }

  setWorkspaceBoundaryRead(policy: "allow" | "ask"): void {
    if (this.workspaceBoundaryRead !== policy) this.bumpPolicyVersion();
    this.workspaceBoundaryRead = policy;
  }

  setMode(mode: PermissionMode): void {
    if (this.mode !== mode) this.bumpPolicyVersion();
    this.mode = mode;
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  /** Effective network-tier approval mode (`"ask"` by domain / `"full"` legacy). */
  getNetworkApproval(): NetworkApproval {
    return this.networkApproval;
  }

  /** Hosts a network-tier call will contact, resolved with this session's
   * search config. Undefined for MCP tools, tools without a declared target,
   * or an input the tool cannot parse. */
  networkTargetFor(tool: ToolDef, input: unknown): NetworkTarget | undefined {
    if (tool.permission !== "network" || tool.mcpMeta || !tool.networkTarget) return undefined;
    try {
      return tool.networkTarget(input as never, { webSearch: this.webSearchConfig });
    } catch {
      return undefined;
    }
  }

  /**
   * When true, `suggest_mode` is auto-allowed (same effect as an Always grant
   * on that tool). Set from session config / "Always switch" on the permission
   * card.
   */
  private autoAcceptModeSuggestions = false;

  setAutoAcceptModeSuggestions(on: boolean): void {
    if (this.autoAcceptModeSuggestions !== on) this.bumpPolicyVersion();
    this.autoAcceptModeSuggestions = on;
  }

  getAutoAcceptModeSuggestions(): boolean {
    return this.autoAcceptModeSuggestions;
  }

 /** Snapshot of all active rules (config + session), for UI display. Always
  * shows the full set regardless of high-risk stripping — the display tells the
  * user what is configured; {@link matchRules} is what preflight evaluates. */
  rules(): RuleBuckets {
    return {
      allow: [...this.sessionRules.allow, ...this.configRules.allow],
      ask: [...this.sessionRules.ask, ...this.configRules.ask],
      deny: [...this.sessionRules.deny, ...this.configRules.deny],
    };
  }

  /** Rule set used for preflight MATCHING. deny/ask are always the full set.
   * allow is stripped of persisted (config/project) rules — and optionally of
   * session "always" rules too — when a high-risk model is active, so a saved
   * blanket allow cannot vouch for the risky model's calls. */
  private matchRules(): RuleBuckets {
    if (!this.ignorePersistedAllows) return this.rules();
    const allow = this.alsoDropSessionAllows ? [] : [...this.sessionRules.allow];
    return {
      allow,
      ask: [...this.sessionRules.ask, ...this.configRules.ask],
      deny: [...this.sessionRules.deny, ...this.configRules.deny],
    };
  }

  /** Mark the active model as high-risk: persisted allow rules are ignored
   * during matching (deny/ask + floors still apply). `dropSessionAllows` also
   * ignores this-session "always allow" grants. Idempotent; call when the model
   * changes. */
  setIgnorePersistedAllows(ignore: boolean, opts?: { dropSessionAllows?: boolean }): void {
    this.ignorePersistedAllows = ignore;
    this.alsoDropSessionAllows = ignore && !!opts?.dropSessionAllows;
    // Called on every model switch: treat it as a policy change even when the
    // high-risk verdict is unchanged.
    this.bumpPolicyVersion();
  }

  /** Whether persisted allow rules are currently ignored (high-risk model). */
  isIgnoringPersistedAllows(): boolean {
    return this.ignorePersistedAllows;
  }

  /** Record an "always"-style decision as a narrowed session rule (an exact
  * bash command line via {@link suggestRule}, not a bare tool name), so only
  * matching calls are auto-allowed this session. Never persisted; lives only as
  * long as this PermissionEngine/Session. deny rules still override (checked
  * first, absolute). */
  addSessionRule(rule: string, effect: RuleEffect = "allow"): void {
    this.sessionRules[effect].push(rule);
    this.bumpPolicyVersion();
    if (this.onRuleAdded) {
      try {
        this.onRuleAdded(rule, effect);
      } catch {
        /* a listener must never break rule bookkeeping */
      }
    }
  }

  /**
   * Record an "Always allow" decision from a sandbox-escalation prompt. Later
   * matching `escalate_sandbox` calls (same command-pattern rules as ordinary
   * bash Always) skip the hard ask floor for this session. Does not widen
   * ordinary (sandboxed) bash allows and is never persisted.
   */
  addSessionEscalationRule(rule: string): void {
    if (!rule.trim() || this.sessionEscalationAllows.includes(rule)) return;
    this.sessionEscalationAllows.push(rule);
    this.bumpPolicyVersion();
    if (this.onRuleAdded) {
      try {
        this.onRuleAdded(rule, "allow");
      } catch {
        /* a listener must never break rule bookkeeping */
      }
    }
  }

  /** True when an escalated bash call matches a prior escalation Always grant. */
  private escalationSessionAllowed(command: string, parsed: NonNullable<ReturnType<typeof parseCommand>>): boolean {
    return bashAllowRule(this.sessionEscalationAllows, command, parsed) !== null;
  }

 /** Listener fired whenever a session rule is added (via an "always" grant or a
  * CRUD hot-load). Lets the owner re-evaluate in-flight permission prompts that
  * the new rule now covers — the pending-batch unlock. At most one listener. */
  private onRuleAdded?: (rule: string, effect: RuleEffect) => void;
  setOnRuleAdded(fn: ((rule: string, effect: RuleEffect) => void) | undefined): void {
    this.onRuleAdded = fn;
  }

 /** Add a config-scoped rule to the LIVE engine (hot-apply a CRUD edit). Fires
  * the rule-added listener so pending prompts a new allow covers unlock. The
  * caller persists it to disk separately; this only updates the in-memory set. */
  addConfigRule(rule: string, effect: RuleEffect): void {
    if (!this.configRules[effect].includes(rule)) {
      this.configRules[effect].push(rule);
      this.bumpPolicyVersion();
    }
    if (this.onRuleAdded) {
      try {
        this.onRuleAdded(rule, effect);
      } catch {
        /* a listener must never break rule bookkeeping */
      }
    }
  }

 /** Remove a config-scoped rule from the LIVE engine (hot-apply a CRUD delete).
  * No-op when absent. */
  removeConfigRule(rule: string, effect: RuleEffect): void {
    const arr = this.configRules[effect];
    const i = arr.indexOf(rule);
    if (i >= 0) {
      arr.splice(i, 1);
      this.bumpPolicyVersion();
    }
  }

  /** Remove the last `count` session rules of `effect` (LIFO) — used by the
  * Session's turn-scoped override cleanup (`allowed-tools` grants live one
  * turn). Removes all of that effect if `count` exceeds the count (no error). */
  removeLastSessionRules(effect: RuleEffect, count: number): void {
    if (count <= 0) return;
    const arr = this.sessionRules[effect];
    const toRemove = Math.min(count, arr.length);
    if (toRemove === 0) return;
    arr.splice(arr.length - toRemove, toRemove);
    this.bumpPolicyVersion();
  }

  /**
  * Derive the "always allow" grant rule, narrowed to the invocation: bash →
  * exact command-line rule; file tools →
  * containing directory; else → bare tool name. Session-scoped; deny overrides.
  */
  static suggestRule(tool: ToolDef, input?: unknown): string {
    if (tool.name === "bash") {
      const primary = extractPrimaryArg("bash", input);
      if (!primary) return "bash";
      return suggestBashRule(primary);
    }
    // Network tools scope to the contacted host: `web_fetch(domain:docs.x.dev)`.
    // Static, so a search provider is resolved from env only; buildRequest
    // attaches the session-accurate rule as `networkDomain.rule`.
    if (tool.permission === "network" && !tool.mcpMeta && tool.networkTarget) {
      try {
        const host = tool.networkTarget(input as never)?.hosts[0];
        if (host) return domainRuleFor(tool.name, host);
      } catch {
        /* unparseable input: fall back to the bare tool name */
      }
    }
 // File tools scope to the target's directory.
    if (tool.permission === "write" || tool.permission === "read") {
      const paths = extractWritePaths(tool.name, input);
      const target = paths[0] ?? extractPrimaryArg(tool.name, input);
      if (target && (target.includes("/") || target.includes("\\"))) {
        const dir = target.replace(/[\\/][^\\/]*$/, "");
        if (dir) return `${tool.name}(${dir}/*)`;
      }
    }
    return tool.name;
  }

 /** Fast check used by the agent loop. Delegates pure policy evaluation to
  * {@link evaluatePermissionPolicy} so engine checks and table-driven policy
  * tests execute the same single implementation. */
  preflight(tool: ToolDef, input: unknown): PermissionCheckResult | "ask" {
    const primary = extractPrimaryArg(tool.name, input);
    const bash = tool.name === "bash" && primary !== undefined ? parseCommand(primary) : undefined;
    const allRules = this.rules();
    const matchAllow = this.matchRules().allow;
    const cwd = this.sandbox?.cwd ?? process.cwd();
    const activeSandbox = this.sandbox && this.sandbox.policy.mode !== "off" ? this.sandbox : undefined;

    return evaluatePermissionPolicy({
      tool,
      input,
      cwd,
      mode: this.mode,
      rules: {
        deny: allRules.deny,
        ask: allRules.ask,
        allow: matchAllow,
      },
      workingSetRoots: this.workingSetRoots(),
      workspaceBoundary: this.workspaceBoundary,
      workspaceBoundaryRead: this.workspaceBoundaryRead,
      escalationGranted:
        bash && isSandboxEscalation(input)
          ? this.escalationSessionAllowed(primary!, bash)
          : false,
      sandboxExpandFor: (p) => Boolean(this.sandboxExpandFor(tool, p)),
      autoAcceptModeSuggestions: this.autoAcceptModeSuggestions,
      memoryAgentWrite: this.memoryAgentWrite,
      sandboxWriteAllowed: activeSandbox
        ? (p) => assertPathAllowed(p, "write", activeSandbox.policy, activeSandbox.cwd).ok
        : undefined,
      sandboxOsEnforced: Boolean(activeSandbox?.osEnforced),
      // Egress counts as restricted only when it is actually enforced: "off",
      // or a "proxy" the OS jail forces traffic through. A cooperative proxy
      // (env vars only) can be bypassed (`curl --noproxy '*'`), and the
      // engine's policy copy may predate the proxy start — both stay unrestricted
      // here, so the curl/wget upload ask keeps applying.
      sandboxNetworkRestricted: activeSandbox
        ? (activeSandbox.policy.networkPolicy?.mode ?? "full") === "off" ||
          (activeSandbox.policy.networkPolicy?.mode === "proxy" &&
            activeSandbox.policy.proxyEnforcement === "enforced")
        : false,
      networkTarget: this.networkTargetFor(tool, input) ?? null,
      networkApproval: this.networkApproval,
    });
  }

  /**
   * Classify WHY {@link preflight} would ask, so `auto`/`dont-ask` differ:
   * "hard" = a safety floor forced it (auto must never allow; dont-ask denies);
   * "soft" = no floor (auto may adjudicate; dont-ask denies).
   */
  askSeverity(tool: ToolDef, input: unknown): "hard" | "soft" {
    const primary = extractPrimaryArg(tool.name, input);
    const bash = tool.name === "bash" && primary !== undefined ? parseCommand(primary) : undefined;
    const cwd = this.sandbox?.cwd ?? process.cwd();

    // Sensitive / git-metadata write floor (file tools).
    if (tool.permission === "write" && tool.name !== "bash") {
      const writePaths = extractWritePaths(tool.name, input);
      const candidates = writePaths.length > 0 ? writePaths : primary ? [primary] : [];
      for (const p of candidates) {
        if (sensitivePathHit(p, "write", cwd) || gitMetadataWriteHit(p, cwd)) return "hard";
      }
    }

    // Same floor for what a bash command writes (redirections, cp/mv/tee/… destinations).
    if (bash && primary) {
      const bashCwd = effectiveBashCwd(input, cwd);
      for (const p of extractBashWriteTargets(primary, bash)) {
        if (sensitivePathHit(p, "write", bashCwd) || gitMetadataWriteHit(p, bashCwd)) return "hard";
      }
      if (gitConfigMutationHit(bash)) return "hard";
    }

    // Bash command touching a sensitive system root with a mutating/dangerous verb.
    if (bash && primary) {
      for (const root of ["/etc", "/boot", "/System", "/usr/bin", "/usr/sbin", "/bin", "/sbin"]) {
        if (new RegExp(`(^|\\s|=|"|')${root}(/|\\s|$)`).test(primary)) {
          const danger = checkDangerousCommand(primary);
          if (!isReadOnlyCommand(primary) || danger.dangerous) return "hard";
          break;
        }
      }
    }

    // Out-of-sandbox write (needs an explicit folder grant).
    {
      const writePaths = extractWritePaths(tool.name, input);
      const candidates = writePaths.length > 0 ? writePaths : primary ? [primary] : [];
      for (const p of candidates) {
        if (this.sandboxExpandFor(tool, p)) return "hard";
      }
    }

    // An explicit `ask` rule the user authored is their deliberate intent.
    // A multi-host call (search with fallbacks) asks when ANY host matches.
    const ask = bash
      ? firstSegmentMatch(this.rules().ask, primary!, bash)
      : (firstMatch(this.rules().ask, tool.name, primary, input) ??
        firstDomainRuleMatchAnyHost(
          this.rules().ask,
          tool.name,
          this.networkTargetFor(tool, input)?.hosts ?? [],
        ));
    if (ask) return "hard";

    // Per-command sandbox escalation is a hard floor unless the user already
    // Always-allowed a matching escalation pattern this session. Checked after
    // the floors and ask rules above (same order as preflight), and a granted
    // escalation that still asked because of a sensitive path stays hard: it
    // would run outside the jail.
    if (bash && isSandboxEscalation(input)) {
      if (!this.escalationSessionAllowed(primary!, bash)) return "hard";
      if (primary && bashSensitiveReadHit(primary, cwd)) return "hard";
    }

    // Any dangerous command is a hard floor, matched allow rule or not.
    if (bash && primary && checkDangerousCommand(primary).dangerous) return "hard";

    return "soft";
  }

  /** Build a permission request to send to the user / frontend. */
  buildRequest(requestId: string, tool: ToolDef, input: unknown): PermissionRequest {
    const primary = extractPrimaryArg(tool.name, input);
    const writePaths = extractWritePaths(tool.name, input);
    let reason = describeReason(tool.permission, tool.name, input);
    if (tool.name === "suggest_mode") {
      const mode = (input as { mode?: unknown } | null)?.mode;
      const why = (input as { reason?: unknown } | null)?.reason;
      const target = typeof mode === "string" ? mode : "?";
      const detail = typeof why === "string" && why.trim() ? why.trim() : "";
      reason =
        `Switch collaboration mode to ${target}. ` +
        `Allow once = this switch; Always allow = auto-accept future mode suggestions.` +
        (detail ? ` ${detail}` : "");
    } else if (tool.name === "plan" && (input as { action?: unknown } | null)?.action === "done") {
      const summary = (input as { summary?: unknown } | null)?.summary;
      reason =
        `Approve plan and switch to agent mode` +
        (typeof summary === "string" && summary.trim()
          ? `:\n${summary.trim()}`
          : ".");
    } else if (tool.name === "memory_write") {
      const scope =
        (input as { scope?: unknown } | null)?.scope === "user" ? "user" : "project";
      reason =
        scope === "user"
          ? "memory_write (scope=user, cross-repo): durable note will apply in other projects too."
          : "memory_write (scope=project): durable note for this project only.";
    }
    let sandboxEscalation: true | undefined;
    const bash = tool.name === "bash" && primary !== undefined ? parseCommand(primary) : undefined;
    const matchedAsk = bash
      ? firstSegmentMatch(this.rules().ask, primary!, bash)
      : firstMatch(this.rules().ask, tool.name, primary, input);
    if (matchedAsk) {
      reason += ` Matched ask rule "${matchedAsk}".`;
    }
    if (tool.name === "bash" && primary) {
      const danger = checkDangerousCommand(primary);
      if (danger.dangerous) reason += ` DANGEROUS: ${danger.why}.`;
      const upload = checkNetworkUpload(primary);
      if (upload.upload) {
        reason += ` NETWORK UPLOAD: ${upload.why}; it may send local data off this machine.`;
      }
      if (isSandboxEscalation(input)) {
        sandboxEscalation = true;
        const why = (input as Record<string, unknown>).justification;
        reason +=
          ` SANDBOX ESCALATION: this command will run WITHOUT the OS sandbox` +
          ` (full host access for this one command).` +
          (typeof why === "string" && why.trim() ? ` Reason: ${why.trim()}` : "");
      }
    }
    // Network-tier call gated by domain: name the host(s) and carry the
    // session-accurate grant rule behind "this domain for the session" /
    // "save to project" (the decisions stay allow / always / always-project).
    let networkDomain: PermissionRequest["networkDomain"];
    const netTarget = this.networkTargetFor(tool, input);
    if (netTarget && netTarget.hosts.length > 0) {
      const host = netTarget.hosts[0]!;
      networkDomain = {
        host,
        hosts: [...netTarget.hosts],
        kind: netTarget.kind,
        rule: domainRuleFor(tool.name, host),
      };
      reason +=
        netTarget.kind === "search"
          ? ` NETWORK DOMAIN: the search query is sent to ${netTarget.hosts.join(", ")}.`
          : ` NETWORK DOMAIN: ${host}.`;
    }
    // Flag a sensitive system/credential target so the approval card states the
    // stakes — this is the ask forced by the sensitive-path floor in preflight.
    {
      const cwd = this.sandbox?.cwd ?? process.cwd();
      const candidates =
        bash && primary
          ? extractBashWriteTargets(primary, bash)
          : writePaths.length > 0
            ? writePaths
            : primary
              ? [primary]
              : [];
      for (const p of candidates) {
        const hit = sensitivePathHit(p, "write", cwd);
        if (hit) {
          reason += ` SENSITIVE PATH: writing under ${hit} (system/credential location).`;
          break;
        }
        const gitHit = gitMetadataWriteHit(p, cwd);
        if (gitHit) {
          reason +=
            ` GIT METADATA: writing under ${gitHit} can corrupt history or plant a hook; ` +
            `use \`git\` subcommands instead.`;
          break;
        }
      }
      if (bash && gitConfigMutationHit(bash)) {
        reason += ` GIT CONFIG: this changes repository configuration that can select hooks or helper commands.`;
      }
    }
    if (tool.name === "apply_patch" && writePaths.length > 0) {
      reason = `Apply patch to ${writePaths.length} file(s):\n${writePaths.map((p) => `  ${p}`).join("\n")}`;
    }
    let sandboxExpand: { path: string } | undefined;
    const expandCandidates = writePaths.length > 0 ? writePaths : primary ? [primary] : [];
    for (const p of expandCandidates) {
      sandboxExpand = this.sandboxExpandFor(tool, p);
      if (sandboxExpand) break;
    }
    if (sandboxExpand) {
      reason =
        `Write path is outside the sandbox writable roots. ` +
        `Allow once adds “${sandboxExpand.path}” for this session; ` +
        `Always allow also saves it to sandbox.writablePaths. ` +
        reason;
    }
    return {
      requestId,
      toolName: tool.name,
      input,
      reason,
      ...(sandboxExpand ? { sandboxExpand } : {}),
      ...(sandboxEscalation ? { sandboxEscalation } : {}),
      ...(networkDomain ? { networkDomain } : {}),
    };
  }

  /**
   * Enrich a permission request so the UI can show actionable context.
   * Mutates `req` in place; safe no-op on failure.
   *
   * - job tools: resolve `job_id` → command
   * - apply_patch: file list (+ keep patch body)
   * - edit_file / write_file: live-disk before/after preview on `req.preview`
   *   (a computed diff attached before the permission prompt)
   */
  async enrichForDisplay(req: PermissionRequest, cwd: string): Promise<void> {
    if (!req.input || typeof req.input !== "object") return;
    const o = req.input as Record<string, unknown>;

    // apply_patch: show file list instead of the raw multi-KB patch blob.
    if (req.toolName === "apply_patch" && typeof o.patch === "string") {
      const { pathsFromApplyPatch } = await import("../tools/apply_patch.js");
      const files = pathsFromApplyPatch(o.patch);
      req.input = {
        files,
        patch: o.patch,
      };
      if (files.length > 0) {
        req.reason = `Apply patch to ${files.length} file(s):\n${files.map((p) => `  ${p}`).join("\n")}`;
      }
      // Patch body is already a diff; surface a truncated form as preview.
      const body = o.patch;
      req.preview =
        body.length > 6_000 ? `${body.slice(0, 6_000)}\n… [patch truncated for approval]` : body;
      return;
    }

    if (req.toolName === "edit_file") {
      await enrichEditPreview(req, cwd, o);
      return;
    }
    if (req.toolName === "write_file") {
      await enrichWritePreview(req, cwd, o);
      return;
    }

    if (
      req.toolName !== "bash_kill" &&
      req.toolName !== "write_stdin" &&
      req.toolName !== "bash_output"
    ) {
      return;
    }
    if (typeof o.job_id !== "string" || !o.job_id) return;
    // Lazy import avoids a permissions ↔ bashJobs cycle at module load.
    const { attachJobCommandForDisplay } = await import("../tools/bashJobs.js");
    const enriched = (await attachJobCommandForDisplay(cwd, o)) as Record<
      string,
      unknown
    >;
    const command = typeof enriched.command === "string" ? enriched.command : undefined;
    const status = typeof enriched.status === "string" ? enriched.status : undefined;
    if (!command) {
      req.reason = `${req.reason} (unknown job ${o.job_id})`;
      return;
    }
    req.input = enriched;
    const statusBit = status ? ` (${status})` : "";
    if (req.toolName === "bash_kill") {
      req.reason = `Stop background job ${o.job_id}${statusBit}: ${command}`;
    } else if (req.toolName === "write_stdin") {
      req.reason = `Send stdin to background job ${o.job_id}${statusBit}: ${command}`;
    } else {
      req.reason = `Read output of background job ${o.job_id}${statusBit}: ${command}`;
    }
  }

 /**
   * Directory to grant when a file write tool targets a path outside the
   * sandbox. Bash is not scanned (the OS jail enforces); expand happens on a
   * write-tool allow or delivery-root approval.
   */
  sandboxExpandFor(
    tool: ToolDef,
    primary: string | undefined,
  ): { path: string } | undefined {
    if (
      !this.sandbox ||
      this.sandbox.policy.mode === "off" ||
      this.sandbox.policy.mode === "read-only" ||
      tool.permission !== "write" ||
      tool.name === "bash" ||
      !primary
    ) {
      return undefined;
    }
    if (!isWriteOutsideSandbox(primary, this.sandbox.policy, this.sandbox.cwd)) {
      return undefined;
    }
    return {
      path: writableRootForTarget(primary, this.sandbox.cwd),
    };
  }
}

/** Compute live-disk edit preview for the approval card (best-effort). */
async function enrichEditPreview(
  req: PermissionRequest,
  cwd: string,
  o: Record<string, unknown>,
): Promise<void> {
  const rel = typeof o.path === "string" ? o.path : typeof o.file_path === "string" ? o.file_path : null;
  if (!rel) return;
  const { readFile } = await import("node:fs/promises");
  const { resolve: resolvePath } = await import("node:path");
  const { applyEditsOnOriginal } = await import("../tools/edit_file.js");
  const { stripUtf8Bom } = await import("../tools/utf8Bom.js");
  const { previewTextDiff } = await import("../tools/previewDiff.js");
  const abs = resolvePath(cwd, rel);
  // The approval card shows this preview to the user (and, on remote/IDE
  // clients, sends it over RPC) before any approval — apply the same
  // sensitive-read floor as the read tools or a write request would leak
  // credential file contents into the card.
  const sensitive = sensitivePathHit(abs, "read", cwd);
  if (sensitive) {
    req.preview = `Preview withheld: ${rel} is under a protected path (${sensitive}).`;
    return;
  }
  let raw: string;
  try {
    raw = await readFile(abs, "utf-8");
  } catch (err) {
    req.preview = `Cannot preview ${rel}: ${(err as Error).message}`;
    return;
  }
  const { text: original } = stripUtf8Bom(raw);
  const edits =
    Array.isArray(o.edits) && o.edits.length > 0
      ? (o.edits as Array<{
          search: string;
          replace: string;
          global_replace?: boolean;
          regex?: boolean;
        }>).map((e) => ({
          search: typeof e.search === "string" ? e.search : "",
          replace: typeof e.replace === "string" ? e.replace : "",
          global_replace: e.global_replace === true,
          regex: e.regex === true,
        }))
      : [
          {
            search: typeof o.search === "string" ? o.search : "",
            replace: typeof o.replace === "string" ? o.replace : "",
            global_replace: o.global_replace === true,
            regex: o.regex === true,
          },
        ];
  if (edits.some((e) => e.search.length === 0)) {
    req.preview = `Cannot preview: empty search`;
    return;
  }
  const batch = applyEditsOnOriginal(original, edits);
  if (!batch.ok || batch.result === undefined) {
    req.preview =
      `Would fail on live disk (${batch.strategy}): ${batch.message}\n` +
      `(path: ${rel})`;
    return;
  }
  req.preview = previewTextDiff(rel, original, batch.result);
}

/** Preview write_file against the live file (overwrite) or as a create. */
async function enrichWritePreview(
  req: PermissionRequest,
  cwd: string,
  o: Record<string, unknown>,
): Promise<void> {
  const rel = typeof o.path === "string" ? o.path : null;
  const content = typeof o.content === "string" ? o.content : null;
  if (!rel || content === null) return;
  if (o.append === true) {
    req.preview = `append → ${rel}\n${content.length > 4_000 ? `${content.slice(0, 4_000)}\n…` : content}`;
    return;
  }
  const { readFile } = await import("node:fs/promises");
  const { resolve: resolvePath } = await import("node:path");
  const { previewTextDiff } = await import("../tools/previewDiff.js");
  const abs = resolvePath(cwd, rel);
  // Same sensitive-read floor as enrichEditPreview: the approval card must not
  // become a read oracle for protected files.
  const sensitive = sensitivePathHit(abs, "read", cwd);
  if (sensitive) {
    req.preview = `Preview withheld: ${rel} is under a protected path (${sensitive}).`;
    return;
  }
  let prev: string | null = null;
  try {
    prev = await readFile(abs, "utf-8");
  } catch {
    prev = null;
  }
  if (prev === null) {
    const body = content.length > 4_000 ? `${content.slice(0, 4_000)}\n…` : content;
    req.preview = `create ${rel}\n${body}`;
    return;
  }
  req.preview = previewTextDiff(rel, prev, content);
}

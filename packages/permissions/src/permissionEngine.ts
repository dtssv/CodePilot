// Permission rules: allow/deny/ask a tool call.
// Syntax: "read_file"; "mcp__github__*" (wildcard); "bash(npm test *)" (glob);
// "bash(/^git status/)" (regex on primary arg).
// Evaluation (first match wins): deny → ask → allow → mode defaults →
// dangerous-command scan → ask.

import { resolve } from "node:path";
import type { CodepilotConfig, WebSearchConfig } from "@codepilot/contracts/config.js";
import type { PermissionMode } from "@codepilot/contracts/modes.js";
import type { PermissionApprovalCategories, PermissionDecision, PermissionRequest } from "@codepilot/contracts/permissions.js";
import type { ToolPermissionDescriptor } from "@codepilot/contracts/toolDescriptor.js";
import {
  assertPathAllowed,
  detectSandboxBackend,
  gitMetadataWriteHit,
  isWriteOutsideSandbox,
  type ResolvedSandbox,
  sensitivePathHit,
  writableRootForTarget,
} from "@codepilot/sandbox/sandbox.js";
import { extractPrimaryArg, isSandboxEscalation } from "./bashRules.js";
import { parseCommand } from "./commandSafety.js";
import { enrichPermissionRequestForDisplay } from "./enrichForDisplay.js";
import { type NetworkApproval, type NetworkTarget, resolveNetworkApproval } from "./networkDomains.js";
import { buildPermissionRequest } from "./permissionRequestBuilder.js";
import { evaluatePermissionPolicyDetailed, type PolicyDecisionDetailed, scanAskSeverity } from "./policyDecision.js";
import { type RuleBuckets, type RuleEffect, RuleStore } from "./ruleStore.js";
import { suggestPermissionRule } from "./suggestRule.js";

export interface PermissionCheckResult {
  decision: PermissionDecision;
  reason: string;
}

export type { RuleBuckets, RuleEffect } from "./ruleStore.js";

/** Process-wide source of {@link PermissionEngine.policyVersion} values, so two
 * engines never report the same version and a cache keyed on it cannot mix
 * results produced under different engines' policies. */
let policyVersionCounter = 0;
function nextPolicyVersion(): number {
  return ++policyVersionCounter;
}

type PermissionEngineConfig = Pick<CodepilotConfig, "permissionMode" | "autoApprove" | "permissions" | "permissionAuto" | "memory" | "sandbox" | "webSearch">;

/** Which config layer each rule came from, highest precedence first. The merged
 * config erases it. Used to explain decisions, never to make them. */
type RuleScopes = Array<{
  scope: import("@codepilot/contracts/permissions.js").PermissionRuleScope;
  rules: { [K in keyof RuleBuckets]?: RuleBuckets[K] | undefined };
}>;

export class PermissionEngine {
  private mode: PermissionMode;
  /** The rule book: config/session buckets + escalation grants + mutation
   * listener. Owned here so the engine's policy logic reads immutable snapshots
   * while CRUD/hot-edit writes funnel through one audited state machine. */
  private readonly ruleStore: RuleStore;
  /** Extra read-only programs from config — classified like the built-in table. */
  private extraReadOnlyPrograms!: ReadonlySet<string>;
  /** Active sandbox policy + cwd. Used for in-root write auto-allow and for
   * detecting out-of-root writes that need a sandbox-expand prompt.
   * `osEnforced` is true only when an OS backend actually jails bash. */
  private sandbox?: { policy: ResolvedSandbox; cwd: string; osEnforced: boolean } | undefined;
  /** Session working directory. `setSandbox` carries it even when sandboxing
   * is off; path semantics must not fall back to the daemon process cwd. */
  private cwd = process.cwd();
  /** `auto`-mode classifier denial tracking. A misfiring classifier must be able
   * to hand control back to the human: once the consecutive or total denial cap
   * is crossed, {@link classifierShouldDefer} returns true and the caller prompts
   * instead of trusting the classifier. */
  private classifierConsecutiveDenials = 0;
  private classifierTotalDenials = 0;
  private autoMaxConsecutiveDenials!: number;
  private autoMaxTotalDenials!: number;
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
  /** Outside-workspace reads on file/shell read targets. Default `allow`:
   * sandbox read fences and the sensitive-read floor remain the enforcement
   * point. Explicit `ask` restores the workspace-boundary prompt. */
  private workspaceBoundaryRead: "allow" | "ask" = "allow";
  private configWorkingDirs: string[] = [];
  private grantedWorkingDirs: string[] = [];
  /** Delivery roots the session has granted (session.ts owns the list). The
   * engine keeps a copy so the boundary check counts them as in-set. */
  private deliveryRoots: string[] = [];
  /** Interactive memory write policy. Default `"explicit"`. */
  private memoryAgentWrite!: "explicit" | "free";
  /** Process-unique cache/policy epoch backing {@link policyVersion}. */
  private policyEpoch = nextPolicyVersion();
  /** Per-engine revision of the rule/mode inputs permission decisions read. */
  private policyRevision = 0;
  /** Network-tier approval: `permissions.network`, else `"full"` only when the
   * user explicitly configured full sandbox egress, else `"ask"` (by domain). */
  private networkApproval!: NetworkApproval;
  /** Search config, so a `web_search` target is the provider this session uses. */
  private webSearchConfig?: WebSearchConfig | undefined;
  private approvalCategories!: Required<PermissionApprovalCategories>;
  private configRuleScopes?: RuleScopes | undefined;

  constructor(config: PermissionEngineConfig = {}, opts?: { ruleScopes?: RuleScopes | undefined }) {
    this.mode = config.permissionMode ?? "ask";
    this.ruleStore = new RuleStore(config, () => this.bumpPolicyVersion());
    this.readSettings(config, opts?.ruleScopes);
  }

  /** Apply a re-read config. Mode, sandbox and everything granted during the
   * session stay as they are. */
  applyConfig(config: PermissionEngineConfig, ruleScopes?: RuleScopes): void {
    this.readSettings(config, ruleScopes);
    this.ruleStore.replaceConfigRules(config);
  }

  private readSettings(config: PermissionEngineConfig, ruleScopes: RuleScopes | undefined): void {
    this.configRuleScopes = ruleScopes;
    this.networkApproval = resolveNetworkApproval(config);
    this.webSearchConfig = config.webSearch;
    this.memoryAgentWrite = config.memory?.agentWrite === "free" ? "free" : "explicit";
    this.extraReadOnlyPrograms = new Set(config.permissions?.readOnlyPrograms);
    this.autoMaxConsecutiveDenials = config.permissionAuto?.maxConsecutiveDenials ?? 3;
    this.autoMaxTotalDenials = config.permissionAuto?.maxTotalDenials ?? 10;
    this.workspaceBoundary = config.permissions?.workspaceBoundary ?? "ask";
    this.workspaceBoundaryRead = config.permissions?.workspaceBoundaryRead ?? "allow";
    this.configWorkingDirs = [...(config.permissions?.additionalWorkingDirectories ?? [])];
    this.approvalCategories = {
      sandbox: config.permissions?.approval?.sandbox !== false,
      rules: config.permissions?.approval?.rules !== false,
      network: config.permissions?.approval?.network !== false,
      plugin: config.permissions?.approval?.plugin !== false,
      mcp: config.permissions?.approval?.mcp !== false,
    };
  }

  /**
   * Changes whenever anything {@link preflight} depends on changes: config /
   * session / escalation rules, permission mode, workspace boundary, working
   * set, sandbox, mode-suggestion auto-accept and the high-risk-model allow
   * stripping (re-applied on every model switch). Monotonic and unique across
   * engines. Anything that replays a result obtained under an earlier allow
   */
  get policyVersion(): number {
    return this.policyEpoch;
  }

  /** Per-engine logical policy revision for durable audit rows. Unlike the
   * process-unique cache epoch, equivalent fresh engines start at the same
   * revision so replayed sessions can compare decision records. */
  get policyAuditRevision(): number {
    return this.policyRevision;
  }

  private bumpPolicyVersion(): void {
    this.policyEpoch = nextPolicyVersion();
    this.policyRevision++;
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
  setSandbox(policy: ResolvedSandbox | undefined, cwd: string, opts?: { osEnforced?: boolean | undefined }): void {
    this.bumpPolicyVersion();
    this.cwd = cwd;
    if (!policy || policy.mode === "off") {
      this.sandbox = undefined;
      return;
    }
    const osEnforced = opts?.osEnforced ?? detectSandboxBackend() !== "none";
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
    if (!this.grantedWorkingDirs.some((x) => resolve(x) === d)) {
      this.grantedWorkingDirs.push(d);
      this.bumpPolicyVersion();
    }
  }

  /** The in-boundary roots the `workspaceBoundary` policy tests against (besides
   * cwd): extra working dirs + sandbox writable roots + delivery roots. */
  private workingSetRoots(): string[] {
    const roots: string[] = [...this.configWorkingDirs, ...this.grantedWorkingDirs, ...this.deliveryRoots];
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

  private unreadWriteProbe?: ((path: string) => boolean | "unobserved" | "evicted") | undefined;

  /** Wire the session's read-before-write probe (exists-on-disk but never
   * read, or evicted by compaction). Optional: hosts without file observation
   * keep the legacy behavior. */
  setUnreadWriteProbe(fn: ((path: string) => boolean | "unobserved" | "evicted") | undefined): void {
    this.unreadWriteProbe = fn;
    this.bumpPolicyVersion();
  }

  /** Hosts a network-tier call will contact, resolved with this session's
   * search config. Undefined for MCP tools, tools without a declared target,
   * or an input the tool cannot parse. */
  networkTargetFor(tool: ToolPermissionDescriptor, input: unknown): NetworkTarget | undefined {
    if (tool.permission !== "network" || tool.mcpMeta || !tool.networkTarget) return undefined;
    try {
      return tool.networkTarget(input as never, {
        ...(this.webSearchConfig !== undefined ? { webSearch: this.webSearchConfig } : {}),
      });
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
   * user what is configured. Preflight does not evaluate this merged view:
   * config allows keep override strength while session allows are fallback
   * grants (see {@link policyInput}). */
  rules(): RuleBuckets {
    return this.ruleStore.rules();
  }

  /** Session-granted rules without the config-file rules the child process
   * reloads itself. Detached execution serializes this snapshot so a parent
   * restart or process boundary does not widen or drop the user's grants. */
  sessionRuleSnapshot(): RuleBuckets {
    return this.ruleStore.sessionRuleSnapshot();
  }

  /** Session-scoped escalation grants (exact unsandboxed command patterns the
   * user approved this session) — for the rules-visibility surface. */
  sessionEscalationSnapshot(): string[] {
    return this.ruleStore.sessionEscalationSnapshot();
  }

  /** Mark the active model as high-risk: persisted allow rules are ignored
   * during matching (deny/ask + floors still apply). `dropSessionAllows` also
   * ignores this-session "always allow" grants. Idempotent; call when the model
   * changes. */
  setIgnorePersistedAllows(ignore: boolean, opts?: { dropSessionAllows?: boolean | undefined }): void {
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
    this.ruleStore.addSessionRule(rule, effect);
  }

  /** Record an "Always allow" decision from a sandbox-escalation prompt. Later
   * matching `escalate_sandbox` calls skip the hard ask floor for this session.
   * Does not widen ordinary (sandboxed) bash allows and is never persisted. */
  addSessionEscalationRule(rule: string): void {
    this.ruleStore.addSessionEscalationRule(rule);
  }

  /** True when an escalated bash call matches a prior escalation Always grant. */
  private escalationSessionAllowed(command: string, parsed: NonNullable<ReturnType<typeof parseCommand>>): boolean {
    return this.ruleStore.escalationSessionAllowed(command, parsed);
  }

  /** Public probe for the failure-driven escalation loop: does a prior
   * escalation-scoped Always grant cover this command line? */
  escalationCovers(command: string): boolean {
    return this.escalationSessionAllowed(command, parseCommand(command));
  }

  setOnRuleAdded(fn: ((rule: string, effect: RuleEffect) => void) | undefined): void {
    this.ruleStore.setOnRuleAdded(fn);
  }

  /** Add a config-scoped rule to the LIVE engine (hot-apply a CRUD edit). Fires
   * the rule-added listener so pending prompts a new allow covers unlock. The
   * caller persists it to disk separately; this only updates the in-memory set. */
  addConfigRule(rule: string, effect: RuleEffect): void {
    this.ruleStore.addConfigRule(rule, effect);
  }

  /** Remove a config-scoped rule from the LIVE engine (hot-apply a CRUD delete).
   * No-op when absent. */
  removeConfigRule(rule: string, effect: RuleEffect): void {
    this.ruleStore.removeConfigRule(rule, effect);
  }

  /** Remove the last `count` session rules of `effect` (LIFO) — used by the
   * Session's turn-scoped override cleanup (`allowed-tools` grants live one
   * turn). Removes all of that effect if `count` exceeds the count (no error). */
  removeLastSessionRules(effect: RuleEffect, count: number): void {
    this.ruleStore.removeLastSessionRules(effect, count);
  }

  /**
   * Derive the "always allow" grant rule, narrowed to the invocation: bash →
   * exact command-line rule; file tools →
   * the exact path; else → bare tool name. Session-scoped; deny overrides.
   */
  static suggestRule(tool: ToolPermissionDescriptor, input?: unknown): string {
    return suggestPermissionRule(tool, input);
  }

  /** Assemble the pure-policy input from live engine state. Shared by
   * {@link preflight} and {@link preflightDetailed} so both evaluate the exact
   * same request. */
  private policyInput(tool: ToolPermissionDescriptor, input: unknown): Parameters<typeof evaluatePermissionPolicyDetailed>[0] {
    const primary = extractPrimaryArg(tool.name, input);
    const bash = tool.name === "bash" && primary !== undefined ? parseCommand(primary) : undefined;
    const allRules = this.rules();
    // Override/fallback split: config rules keep override strength in the
    // base layer; session "always" grants move to the fallback layer that
    // only settles asks. High-risk stripping removes exactly the same rules
    // as before — persisted allows drop from the base layer, session grants
    // from the fallback layer when `alsoDropSessionAllows`.
    const overrideAllow = this.ignorePersistedAllows ? [] : this.ruleStore.configAllowSnapshot();
    const fallbackAllow = this.ignorePersistedAllows && this.alsoDropSessionAllows ? [] : this.ruleStore.sessionAllowSnapshot();
    const cwd = this.sandbox?.cwd ?? this.cwd;
    const activeSandbox = this.sandbox && this.sandbox.policy.mode !== "off" ? this.sandbox : undefined;

    return {
      tool,
      input,
      cwd,
      mode: this.mode,
      rules: {
        deny: allRules.deny,
        ask: allRules.ask,
        allow: overrideAllow,
      },
      // Scope attribution: session grants first (nearest editable layer —
      // the interactive "always" the user just gave), then the config
      // layers in the precedence order the composition root supplied.
      // Attribution is metadata only; evaluation reads the flat buckets
      // exactly as before.
      ruleScopes: [
        {
          scope: "session" as const,
          rules: this.ruleStore.sessionRuleSnapshot(),
        },
        ...(this.configRuleScopes ?? []),
      ],
      fallbackAllow,
      workingSetRoots: this.workingSetRoots(),
      extraReadOnlyPrograms: this.extraReadOnlyPrograms,
      workspaceBoundary: this.workspaceBoundary,
      workspaceBoundaryRead: this.workspaceBoundaryRead,
      escalationGranted: bash && isSandboxEscalation(input) ? this.escalationSessionAllowed(primary!, bash) : false,
      sandboxExpandFor: (p) => Boolean(this.sandboxExpandFor(tool, p)),
      autoAcceptModeSuggestions: this.autoAcceptModeSuggestions,
      memoryAgentWrite: this.memoryAgentWrite,
      sandboxWriteAllowed: activeSandbox ? (p) => assertPathAllowed(p, "write", activeSandbox.policy, activeSandbox.cwd).ok : undefined,
      sandboxOsEnforced: Boolean(activeSandbox?.osEnforced),
      sandboxStrictRead: activeSandbox?.policy.strictReadModel === true,
      // Egress counts as restricted only when it is actually enforced: "off",
      // or a "proxy" the OS jail forces traffic through. A cooperative proxy
      // (env vars only) can be bypassed (`curl --noproxy '*'`), and the
      // engine's policy copy may predate the proxy start — both stay unrestricted
      // here, so the curl/wget upload ask keeps applying.
      sandboxNetworkRestricted: activeSandbox
        ? (activeSandbox.policy.networkPolicy?.mode ?? "full") === "off" ||
          (activeSandbox.policy.networkPolicy?.mode === "proxy" && activeSandbox.policy.proxyEnforcement === "enforced")
        : false,
      networkTarget: this.networkTargetFor(tool, input) ?? null,
      networkApproval: this.networkApproval,
      permissionCheckContext: {
        cwd,
        permissionMode: this.mode,
        ...(activeSandbox
          ? {
              sandbox: activeSandbox.policy,
              sandboxOsEnforced: activeSandbox.osEnforced,
            }
          : {}),
        ...(this.webSearchConfig ? { webSearch: this.webSearchConfig } : {}),
      },
      ...(this.unreadWriteProbe ? { unreadWriteTarget: this.unreadWriteProbe } : {}),
    };
  }

  /** Structured preflight: the verdict plus machine-readable provenance saying
   * WHICH input decided it (rule / floor / boundary / mode / sandbox …). */
  preflightDetailed(tool: ToolPermissionDescriptor, input: unknown): PolicyDecisionDetailed {
    const detailed = evaluatePermissionPolicyDetailed(this.policyInput(tool, input));
    if (detailed.decision !== "ask") return detailed;
    const category = this.disabledApprovalCategory(detailed, tool);
    if (!category) return detailed;
    return {
      ...detailed,
      decision: "deny",
      reason: `${detailed.reason} Denied because ${category} approval prompts are disabled.`,
    };
  }

  private disabledApprovalCategory(detailed: PolicyDecisionDetailed, tool: ToolPermissionDescriptor): keyof PermissionApprovalCategories | null {
    if ((detailed.provenance.kind === "escalation" || detailed.provenance.kind === "sandbox-expand") && !this.approvalCategories.sandbox) {
      return "sandbox";
    }
    if (detailed.provenance.kind === "ask-rule" && !this.approvalCategories.rules) return "rules";
    if (detailed.provenance.kind === "network" && !this.approvalCategories.network) return "network";
    if (tool.source === "plugin" && !this.approvalCategories.plugin) return "plugin";
    if (tool.source === "mcp" && !this.approvalCategories.mcp) return "mcp";
    return null;
  }

  /** Fast check used by the agent loop. Delegates pure policy evaluation to
   * {@link evaluatePermissionPolicyDetailed} so engine checks and table-driven
   * policy tests execute the same single implementation; the structured
   * provenance is stripped here — consumers that want it use preflightDetailed. */
  preflight(tool: ToolPermissionDescriptor, input: unknown): PermissionCheckResult | "ask" {
    const detailed = this.preflightDetailed(tool, input);
    if (detailed.decision === "ask") return "ask";
    return { decision: detailed.decision, reason: detailed.reason };
  }

  /**
   * Classify WHY {@link preflight} would ask, so `auto`/`dont-ask` differ:
   * "hard" = a safety floor forced it (auto must never allow; dont-ask denies);
   * "soft" = no floor (auto may adjudicate; dont-ask denies).
   */
  /** Hard/soft auto-adjudication severity. Thin delegation over the same
   * assembled policy input the decision itself used — the scan logic lives in
   * exactly one place ({@link scanAskSeverity}), so severity can never drift
   * from the decision orchestration. */
  askSeverity(tool: ToolPermissionDescriptor, input: unknown): "hard" | "soft" {
    return scanAskSeverity(this.policyInput(tool, input));
  }

  /** Build a permission request to send to the user / frontend. The decision
   * details travel with it so the request can state exactly what an "always"
   * grant would record — or omit the proposal when no grant can settle the
   * ask (hard floor, invisible payload, user-authored ask rule). */
  buildRequest(
    requestId: string,
    tool: ToolPermissionDescriptor,
    input: unknown,
    details?: PolicyDecisionDetailed,
    overrides?: { sandboxExpand?: { path: string } },
  ): PermissionRequest {
    const decisionDetails = details ?? evaluatePermissionPolicyDetailed(this.policyInput(tool, input));
    return buildPermissionRequest(
      {
        rules: () => this.rules(),
        networkTargetFor: (t, i) => this.networkTargetFor(t, i),
        sandboxExpandFor: (t, primary) => this.sandboxExpandFor(t, primary),
        sandbox: this.sandbox,
        coverageAllowRules: () => [...this.ruleStore.configAllowSnapshot(), ...this.ruleStore.sessionAllowSnapshot()],
      },
      requestId,
      tool,
      input,
      decisionDetails,
      overrides,
    );
  }
  /** Display enrichment for the approval card — presentation logic lives in
   * enrichForDisplay.ts; the sensitive-read floor travels with it. */
  async enrichForDisplay(req: PermissionRequest, cwd: string): Promise<void> {
    await enrichPermissionRequestForDisplay(req, cwd);
  }

  /**
   * Directory to grant when a file-write tool targets a path outside the
   * sandbox. Bash writes are handled after the OS jail attributes a concrete
   * denial, through the same folder-grant flow. Sensitive and repository-
   * metadata targets stay on their hard-floor ask and never become a reusable
   * folder grant.
   */
  sandboxExpandFor(tool: ToolPermissionDescriptor, target: string | undefined): { path: string } | undefined {
    if (!this.sandbox || this.sandbox.policy.mode === "off" || this.sandbox.policy.mode === "read-only" || !target) {
      return undefined;
    }
    if (tool.permission !== "write") return undefined;
    const cwd = this.sandbox.cwd;
    if (sensitivePathHit(target, "write", cwd) || gitMetadataWriteHit(target, cwd)) return undefined;
    if (!isWriteOutsideSandbox(target, this.sandbox.policy, cwd)) return undefined;
    const path = writableRootForTarget(target, cwd);
    if (!path || sensitivePathHit(path, "write", cwd) || gitMetadataWriteHit(path, cwd)) return undefined;
    return { path };
  }
}

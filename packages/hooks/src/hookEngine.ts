// Hook event semantics: what each lifecycle event means. The engine owns the
// hook table, matcher resolution, fail-policy resolution, and the per-event
// merge/rewrite rules; single-hook execution mechanics live in hookRunner.ts.

import type { HooksConfig } from "@codepilot/contracts/hooks.js";
import type { HookResolvers } from "./hooksHandlers.js";
import { withRuntimeHookProvenance } from "./hookProvenance.js";
import { HookRunner } from "./hookRunner.js";
import { type HookEntry, type HookEvent, type PreHookResult, type PostHookResult, type UserPromptHookResult, type SimpleHookResult } from "./hookEvents.js";
import { HookEventContext } from "./hookEventContext.js";
import { HookToolEvents } from "./hookToolEvents.js";
import { HookGateEvents } from "./hookGateEvents.js";
import { HookObservationEvents } from "./hookObservationEvents.js";
import { runPermissionCheckChain, runSystemPromptSectionChain, runTurnErrorChain } from "./hookAdjudication.js";

export class HookEngine {
  private readonly hooks: Record<HookEvent, HookEntry[]>;
  /** Execution mechanics: trust, resolvers, sandbox policy, audit observation.
   * Owned by the runner so no event-semantics change can drift execution behavior. */
  private readonly runner: HookRunner;
  private readonly failPolicy: HooksConfig["failPolicy"];
  private readonly eventContext: HookEventContext;
  private readonly toolEvents: HookToolEvents;
  private readonly gateEvents: HookGateEvents;
  private readonly observationEvents: HookObservationEvents;

  constructor(config: HooksConfig | undefined, cwd: string) {
    this.failPolicy = config?.failPolicy;
    this.hooks = {
      SessionStart: withRuntimeHookProvenance(config?.SessionStart),
      SessionEnd: withRuntimeHookProvenance(config?.SessionEnd),
      Setup: withRuntimeHookProvenance(config?.Setup),
      UserPromptSubmit: withRuntimeHookProvenance(config?.UserPromptSubmit),
      PreToolUse: withRuntimeHookProvenance(config?.PreToolUse),
      PostToolUse: withRuntimeHookProvenance(config?.PostToolUse),
      PostToolUseFailure: withRuntimeHookProvenance(config?.PostToolUseFailure),
      PermissionCheck: withRuntimeHookProvenance(config?.PermissionCheck),
      SystemPromptSection: withRuntimeHookProvenance(config?.SystemPromptSection),
      PermissionRequest: withRuntimeHookProvenance(config?.PermissionRequest),
      PermissionDenied: withRuntimeHookProvenance(config?.PermissionDenied),
      PostPermissionDecision: withRuntimeHookProvenance(config?.PostPermissionDecision),
      PreCompact: withRuntimeHookProvenance(config?.PreCompact),
      PostCompact: withRuntimeHookProvenance(config?.PostCompact),
      SubagentStart: withRuntimeHookProvenance(config?.SubagentStart),
      SubagentStop: withRuntimeHookProvenance(config?.SubagentStop),
      FileChanged: withRuntimeHookProvenance(config?.FileChanged),
      CwdChanged: withRuntimeHookProvenance(config?.CwdChanged),
      WorktreeCreate: withRuntimeHookProvenance(config?.WorktreeCreate),
      PostToolBatch: withRuntimeHookProvenance(config?.PostToolBatch),
      WorktreeRemove: withRuntimeHookProvenance(config?.WorktreeRemove),
      ModelSwitch: withRuntimeHookProvenance(config?.ModelSwitch),
      TurnError: withRuntimeHookProvenance(config?.TurnError),
      Notification: withRuntimeHookProvenance(config?.Notification),
      Stop: withRuntimeHookProvenance(config?.Stop),
    };
    this.runner = new HookRunner(cwd);
    this.eventContext = new HookEventContext(this.hooks, this.runner, cwd, this.failPolicy);
    this.toolEvents = new HookToolEvents(this.eventContext);
    this.gateEvents = new HookGateEvents(this.eventContext);
    this.observationEvents = new HookObservationEvents(this.eventContext);
  }

  /** Pass the session's resolved sandbox policy for command hooks;
   * undefined/`off` leaves hooks unsandboxed. */
  setCommandSandbox(policy: import("@codepilot/sandbox/sandbox.js").ResolvedSandbox | undefined): void {
    this.runner.setCommandSandbox(policy);
  }

  get onWarning(): ((message: string) => void) | undefined {
    return this.runner.onWarning;
  }
  set onWarning(fn: ((message: string) => void) | undefined) {
    this.runner.onWarning = fn;
  }
  get onExecution(): HookRunner["onExecution"] {
    return this.runner.onExecution;
  }
  set onExecution(fn: HookRunner["onExecution"]) {
    this.runner.onExecution = fn;
  }

  // ---- Hook trust (hash-based review) — owned by the runner; thin delegates ----

  setTrustFile(path: string): void {
    this.runner.setTrustFile(path);
  }

  /** Explicit ungated execution for tests/embedders — see runner. */
  setTrustInert(): void {
    this.runner.setTrustInert();
  }

  async loadTrustedHashes(): Promise<void> {
    await this.runner.loadTrustedHashes();
  }

  isTrusted(hook: HookEntry): boolean {
    return this.runner.isTrusted(hook);
  }

  async approveHook(subject: string): Promise<void> {
    await this.runner.approveHook(subject);
  }

  async approveHookEntry(hook: HookEntry): Promise<void> {
    await this.runner.approveHookEntry(hook);
  }

  getTrustedHashes(): Set<string> {
    return this.runner.getTrustedHashes();
  }

  hasHooks(event: HookEvent): boolean {
    return this.hooks[event].length > 0;
  }

  /** List configured hooks for an event (for `/hooks` introspection). */
  listHooks(event: HookEvent): HookEntry[] {
    return this.hooks[event].slice();
  }

  async runPreToolUse(toolName: string, input: unknown): Promise<PreHookResult> {
    return this.toolEvents.runPreToolUse(toolName, input);
  }

  async runPostToolUse(toolName: string, input: unknown, result: string, isError: boolean): Promise<PostHookResult> {
    return this.toolEvents.runPostToolUse(toolName, input, result, isError);
  }

  async runPostToolUseFailure(toolName: string, input: unknown, result: string): Promise<PostHookResult> {
    return this.toolEvents.runPostToolUseFailure(toolName, input, result);
  }

  async runPermissionRequest(payload: {
    tool: string;
    input?: unknown | undefined;
    requestId: string;
    reason?: string | undefined;
  }): Promise<SimpleHookResult> {
    return this.observationEvents.runPermissionRequest(payload);
  }

  async runPermissionDenied(payload: {
    tool: string;
    input?: unknown | undefined;
    reason?: string | undefined;
    scope: string;
    cause?: {
      kind: string;
      detail?: string | undefined;
      subject?: string | undefined;
    };
  }): Promise<SimpleHookResult> {
    return this.observationEvents.runPermissionDenied(payload);
  }

  /** The PermissionCheck adjudication chain. Unlike observational permission
   * events this one DECIDES: the chain's verdict replaces the internal ask.
   * Returns undefined when no entries match — callers then skip the chain
   * entirely rather than paying a no-op execution. */
  async runPermissionCheck(
    input: import("@codepilot/contracts/hooks.js").PermissionCheckHookInput,
  ): Promise<import("./hookAdjudication.js").PermissionChainResult | undefined> {
    const entries = this.eventContext.matching("PermissionCheck", input.tool, {
      tool: input.tool,
    });
    if (entries.length === 0) return undefined;
    return runPermissionCheckChain(this.eventContext, entries, input);
  }

  /** The SystemPromptSection adjudication chain: hooks rewrite or delete one
   * materialized section before it joins the static prefix. Returns undefined
   * when no entries match — the section then assembles unadjudicated. */
  async runSystemPromptSection(
    input: import("@codepilot/contracts/hooks.js").SystemPromptSectionHookInput,
  ): Promise<import("./hookAdjudication.js").SectionChainResult | undefined> {
    const entries = this.eventContext.matching("SystemPromptSection", input.section, { tool: input.section });
    if (entries.length === 0) return undefined;
    return runSystemPromptSectionChain(this.eventContext, entries, input);
  }

  /** The TurnError adjudication chain: hooks adjudicate whether a failed
   * provider turn retries or ends. Returns undefined when no entries match —
   * the kernel recovery policy then applies unadjudicated. */
  async runTurnError(
    input: import("@codepilot/contracts/hooks.js").TurnErrorHookInput,
  ): Promise<import("./hookAdjudication.js").TurnErrorChainResult | undefined> {
    const entries = this.eventContext.matching("TurnError", input.failureKind, {
      failureKind: input.failureKind,
    });
    if (entries.length === 0) return undefined;
    return runTurnErrorChain(this.eventContext, entries, input);
  }

  async runPostPermissionDecision(payload: {
    tool: string;
    decision: string;
    reason?: string | undefined;
    scope: string;
    cause?: {
      kind: string;
      detail?: string | undefined;
      subject?: string | undefined;
    };
    input?: unknown | undefined;
  }): Promise<SimpleHookResult> {
    return this.observationEvents.runPostPermissionDecision(payload);
  }

  async runUserPromptSubmit(prompt: string): Promise<UserPromptHookResult> {
    return this.gateEvents.runUserPromptSubmit(prompt);
  }

  async runPreCompact(trigger: "manual" | "auto", customInstructions?: string): Promise<PreHookResult> {
    return this.gateEvents.runPreCompact(trigger, customInstructions);
  }

  async runPostCompact(trigger: "manual" | "auto", compactSummary: string): Promise<SimpleHookResult> {
    return this.observationEvents.runPostCompact(trigger, compactSummary);
  }

  async runSessionEnd(payload: { sessionId?: string | undefined } = {}): Promise<SimpleHookResult> {
    return this.observationEvents.runSessionEnd(payload);
  }

  async runSessionStart(source: "startup" | "resume" | "clear" | "compact" | "fork"): Promise<SimpleHookResult> {
    return this.observationEvents.runSessionStart(source);
  }

  async runSubagentStop(agentType: string, conclusion: string, extra: Record<string, unknown> = {}): Promise<PreHookResult> {
    return this.gateEvents.runSubagentStop(agentType, conclusion, extra);
  }

  async runSetup(payload: { resumed: boolean; sessionId?: string | undefined }): Promise<SimpleHookResult> {
    return this.observationEvents.runSetup(payload);
  }

  async runSubagentStart(agentType: string, payload: Record<string, unknown>): Promise<SimpleHookResult> {
    return this.observationEvents.runSubagentStart(agentType, payload);
  }

  async runFileChanged(payload: { path: string; change: "create" | "modify" | "delete"; tool?: string | undefined }): Promise<SimpleHookResult> {
    return this.observationEvents.runFileChanged(payload);
  }

  async runCwdChanged(payload: { previous: string; next: string; reason?: string | undefined }): Promise<SimpleHookResult> {
    return this.observationEvents.runCwdChanged(payload);
  }

  async runWorktreeCreate(payload: { path: string; branch: string; baseRef: string; repoRoot: string; label?: string | undefined }): Promise<SimpleHookResult> {
    return this.observationEvents.runWorktreeCreate(payload);
  }

  /** Observational: fires once after a parallel tool batch drains. Matcher:
   * regex against the comma-joined tool names in call order. */
  async runPostToolBatch(payload: { tools: { tool: string; isError: boolean; aborted?: boolean | undefined }[] }): Promise<SimpleHookResult> {
    return this.observationEvents.runPostToolBatch(payload);
  }

  /** Observational: isolated subagent worktree teardown at end of run —
   * the symmetric counterpart of WorktreeCreate. Matcher: "*". */
  async runWorktreeRemove(payload: {
    path: string;
    branch?: string | undefined;
    keepBranch?: boolean | undefined;
    agentId?: string | undefined;
  }): Promise<SimpleHookResult> {
    return this.observationEvents.runWorktreeRemove(payload);
  }

  /** Decision gate: fires before a mid-session model switch applies. A block
   * decision refuses the switch; failures close (block) by default — a
   * policy gate must never silently allow. Matcher: target model name. */
  async runModelSwitch(payload: { from: string; to: string; provider?: string | undefined }): Promise<PreHookResult> {
    return this.gateEvents.runModelSwitch(payload);
  }

  async runSimple(event: "Notification" | "Stop", payload: Record<string, unknown>): Promise<void> {
    return this.observationEvents.runSimple(event, payload);
  }

  async runStop(payload: Record<string, unknown> = {}): Promise<PreHookResult> {
    return this.gateEvents.runStop(payload);
  }

  setResolvers(opts: HookResolvers): void {
    this.runner.setResolvers(opts);
  }

  getResolvers(): HookResolvers {
    return this.runner.getResolvers();
  }
}

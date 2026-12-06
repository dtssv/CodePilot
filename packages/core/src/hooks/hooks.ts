// Hook system: external scripts/handlers at agent lifecycle events
// (PreToolUse, PostToolUse, Stop, etc.) that observe or block tool execution.
// Exit 0 = OK; exit 2 = BLOCK (stderr = reason); other nonzero = warning.
// Handlers may emit JSON (decision, feedback, updatedInput, updatedResult, prompt).

import type { Event, HookEventName, HooksConfig, HookEntryConfig } from "../types.js";
import { HookTrustStore, hashCommand, trustSubject } from "./hooks-trust.js";
import { withRuntimeHookProvenance } from "./hookProvenance.js";
import {
  dispatchHook,
  extractJson,
  interpretDecision,
  matchDiscriminator,
  type HookResolvers,
  type HookRawResult,
} from "./hooks-handlers.js";
// Re-export the trust + handler helpers so existing `from "./hooks.js"`
// imports keep resolving.
export { hashCommand, trustSubject, HookTrustStore } from "./hooks-trust.js";
export {
  interpretDecision,
  extractJson,
  matchDiscriminator,
  dispatchHook,
  runCommandHook,
  runHttpHook,
  runMcpToolHook,
  runPromptHook,
  runAgentHook,
} from "./hooks-handlers.js";
export type {
  HookDecision,
  HookRawResult,
  HookResolvers,
} from "./hooks-handlers.js";

export type HookEvent = HookEventName;

/** All events the engine knows about, in a stable order for iteration. */
export const ALL_HOOK_EVENTS: HookEvent[] = [
  "SessionStart",
  "SessionEnd",
  "Setup",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "PermissionDenied",
  "PostPermissionDecision",
  "PreCompact",
  "PostCompact",
  "SubagentStart",
  "SubagentStop",
  "FileChanged",
  "CwdChanged",
  "WorktreeCreate",
  "Notification",
  "Stop",
];

export interface HookEntry extends HookEntryConfig {
 /** Optional per-event matcher field name override. Normally inferred
 * from the event type. Rarely needed. */
  matchField?: string;
}

export function hookLabel(h: HookEntryConfig): string {
  const handler = h.command ?? h.http ?? h.mcpTool ?? h.prompt ?? h.agent ?? "handler";
  const p = h.provenance;
  if (!p) return handler;
  const origin =
    p.kind === "plugin"
      ? `plugin ${p.name ?? "unknown"}`
      : p.kind === "config"
        ? `config ${p.layer ?? "layer"}`
        : "runtime";
  return `${handler} [${origin}]`;
}

export interface PreHookResult {
  action: "allow" | "block";
  reason?: string;
 /** Rewritten tool input. When present, replaces the
 * original input before execution. Only the first hook's replacement
 * wins; subsequent hooks see the rewritten input. */
  updatedInput?: unknown;
 /** Extra compact instructions a PreCompact hook returned (its stdout JSON
  * `additionalInstructions`/`additional_instructions`). Merged into the
  * summariser's "Additional Instructions" block. Blocks from multiple hooks are
  * concatenated. Undefined when no hook supplied any. */
  additionalInstructions?: string;
  warnings: string[];
}

export interface PostHookResult {
 /** Extra text appended to the tool result the model sees. */
  feedback?: string;
 /** Replacement tool-result text. When a PostToolUse hook returns
  * `{"updatedResult":"…"}`, it REPLACES the output the model sees (redaction /
  * sanitization / summarization), unlike `feedback` which only appends. The
  * first hook to return one wins; later hooks run against the rewritten text.
  * Undefined means no hook rewrote the result. */
  updatedResult?: string;
  warnings: string[];
}

export interface UserPromptHookResult {
 /** Allow the prompt through (possibly rewritten). */
  action: "allow" | "block";
 /** Rewritten prompt (only honoured on the first hook that returns one). */
  rewrittenPrompt?: string;
  reason?: string;
  warnings: string[];
}

export interface SimpleHookResult {
  warnings: string[];
}

/**
 * The default matcher field for each event type. Events not listed here
 * match against "*" (i.e. every hook for that event fires).
 */
const DEFAULT_MATCH_FIELD: Partial<Record<HookEvent, string>> = {
  PreToolUse: "tool",
  PostToolUse: "tool",
  PostToolUseFailure: "tool",
  PermissionRequest: "tool",
  PermissionDenied: "tool",
  PostPermissionDecision: "tool",
  SessionStart: "source",
  PreCompact: "trigger",
  PostCompact: "trigger",
  SubagentStart: "agent_type",
  SubagentStop: "agent_type",
  FileChanged: "path",
};

export class HookEngine {
  private readonly hooks: Record<HookEvent, HookEntry[]>;
  private trust: HookTrustStore;
 /** Optional resolvers for non-command/http handler types. Wired by the
 * session when MCP, provider, or sub-agent infrastructure is available. */
  private resolvers: HookResolvers = {};
 /** Told once per command about hooks skipped as untrusted, so a guard the
 * user relies on doesn't go silently inactive. */
  onWarning?: (message: string) => void;
  private warnedUntrusted = new Set<string>();
 /** When set, command hooks run under this OS sandbox policy. Undefined means
  * no sandbox policy was wired by the host. */
  private commandSandbox?: import("../sandbox/sandbox.js").ResolvedSandbox;
  /** Execution observer used by Session to persist a redaction-safe hook audit. */
  onExecution?: (
    e:
      | Extract<Event, { type: "hook_execution" }>
      | Extract<Event, { type: "hook_rewrite" }>,
  ) => void;

  private readonly failPolicy: HooksConfig["failPolicy"];

  constructor(
    config: HooksConfig | undefined,
    private readonly cwd: string,
  ) {
    this.failPolicy = config?.failPolicy;
    this.hooks = {
      SessionStart: withRuntimeHookProvenance(config?.SessionStart),
      SessionEnd: withRuntimeHookProvenance(config?.SessionEnd),
      Setup: withRuntimeHookProvenance(config?.Setup),
      UserPromptSubmit: withRuntimeHookProvenance(config?.UserPromptSubmit),
      PreToolUse: withRuntimeHookProvenance(config?.PreToolUse),
      PostToolUse: withRuntimeHookProvenance(config?.PostToolUse),
      PostToolUseFailure: withRuntimeHookProvenance(config?.PostToolUseFailure),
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
      Notification: withRuntimeHookProvenance(config?.Notification),
      Stop: withRuntimeHookProvenance(config?.Stop),
    };
    this.trust = new HookTrustStore();
  }

  /** Pass the session's resolved sandbox policy for command hooks;
   * undefined/`off` leaves hooks unsandboxed. */
  setCommandSandbox(policy: import("../sandbox/sandbox.js").ResolvedSandbox | undefined): void {
    this.commandSandbox = policy && policy.mode !== "off" ? policy : undefined;
  }

 // ---- Hook trust (hash-based review) ----
 //
 // `command`/`http` hooks require per-subject SHA-256 approval before running;
 // approved hashes persist to `.codepilot/hook_trust.json`, unapproved are
 // skipped (fail-safe). `mcp_tool`/`prompt`/`agent` handlers are exempt.

 /** Set the trust file path (typically `<cwd>/.codepilot/hook_trust.json`).
 * When set, command and http hooks are gated on hash approval. Call
 * `loadTrustedHashes` after setting this. */
  setTrustFile(path: string): void {
    this.trust = new HookTrustStore(path);
  }

 /** Load approved hook hashes from the trust file. */
  async loadTrustedHashes(): Promise<void> {
    await this.trust.load();
  }

 /** Check if a hook is trusted (hash approved). Returns true when trust is not
 * configured (backwards-compatible default) or for exempt handler types. */
  isTrusted(hook: HookEntry): boolean {
    return this.trust.isTrusted(hook);
  }

 /** Approve a trust subject's hash and persist it. Pass a raw command string
 * for command hooks; for http hooks derive the subject with
 * `trustSubject(hook)` (or use `approveHookEntry`). */
  async approveHook(subject: string): Promise<void> {
    await this.trust.approve(subject);
  }

 /** Approve a hook by its entry, computing the correct trust subject for the
 * handler type (command string vs. http method+URL+headers). No-op for exempt
 * handler types. */
  async approveHookEntry(hook: HookEntry): Promise<void> {
    const subject = trustSubject(hook);
    if (subject !== null) await this.trust.approve(subject);
  }

 /** Get the set of approved trust-subject hashes (for UI display). */
  getTrustedHashes(): Set<string> {
    return this.trust.getApproved();
  }

  hasHooks(event: HookEvent): boolean {
    return this.hooks[event].length > 0;
  }

 /** List configured hooks for an event (for `/hooks` introspection). */
  listHooks(event: HookEvent): HookEntry[] {
    return this.hooks[event].slice();
  }

 /** Classify a hook execution failure in the exact precedence the inline
  * checks always used. Returns null when the run is healthy (empty stdout is
  * a normal "no opinion" allow). */
  private static classifyFailure(r: HookRawResult): string | null {
    const invalidJson = r.stdout.trim().length > 0 && extractJson(r.stdout) === null;
    if (r.timedOut) return "timed out";
    if (r.untrusted === true) return "not trusted";
    if (r.code !== null && r.code !== 0) return `exited ${r.code}`;
    if (invalidJson) return "returned invalid JSON";
    return null;
  }

  /** Fail-open/fail-closed resolution for one hook on a decision-gate event:
  * the hook's own `failClosed` flag wins; otherwise the event-type default
  * from `hooks.failPolicy`; otherwise fail-open (the documented default —
  * observational events never reach this helper at all). */
  private failClosedFor(h: HookEntryConfig, event: HookEvent): boolean {
    if (h.failClosed !== undefined) return h.failClosed;
    return this.failPolicy?.[event] === "closed";
  }

 /** Run PreToolUse hooks. First blocking hook wins. A hook may also
 * rewrite the tool input via JSON `{"updatedInput": {...}}`. */
  async runPreToolUse(
    toolName: string,
    input: unknown,
  ): Promise<PreHookResult> {
    const warnings: string[] = [];
    let current = input;
    let updated: unknown | undefined;
    for (const h of this.matching("PreToolUse", toolName, { tool: toolName })) {
      const r = await this.runHook(h, {
        event: "PreToolUse",
        tool: toolName,
        input: current,
        cwd: this.cwd,
      });
      const decision = interpretDecision(r);
      if (decision.action === "block") {
        return {
          action: "block",
          reason:
            decision.reason ?? `blocked by PreToolUse hook (${hookLabel(h)})`,
          warnings,
        };
      }
      // fail-closed: a hook that crashed, timed out, was not trusted, or
      // emitted non-empty invalid JSON must block instead of silently
      // allowing the tool. Empty stdout is a normal "no opinion" allow.
      const failureDetail = HookEngine.classifyFailure(r);
      if (failureDetail !== null && this.failClosedFor(h, "PreToolUse")) {
        const reason = `PreToolUse hook "${hookLabel(h)}" ${failureDetail} (failClosed)`;
        warnings.push(reason);
        return { action: "block", reason, warnings };
      }
      if (decision.updatedInput !== undefined && updated === undefined) {
        // Audit BEFORE applying: the rewrite is the security-relevant fact.
        // The original proposal is already in the transcript (assistant
        // tool_use); this row is the only record of what the hook turned it
        // into. Input-bearing by purpose — capped previews, truncation marked.
        this.emitRewriteAudit(h, "PreToolUse", toolName, "input", current, decision.updatedInput);
        updated = decision.updatedInput;
        current = updated;
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PreToolUse hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut)
        warnings.push(`PreToolUse hook "${hookLabel(h)}" timed out`);
    }
    return { action: "allow", updatedInput: updated, warnings };
  }

 /**
  * Run PostToolUse hooks. Appends stdout feedback to the result; a hook may
  * REPLACE the result via `{"updatedResult":"…"}` (first wins, later hooks see
  * the rewritten text; feedback still appends on top). Rewritten text ≤ 50k.
  */
  async runPostToolUse(
    toolName: string,
    input: unknown,
    result: string,
    isError: boolean,
  ): Promise<PostHookResult> {
    const warnings: string[] = [];
    const feedback: string[] = [];
    let current = result;
    let updatedResult: string | undefined;
    for (const h of this.matching("PostToolUse", toolName, { tool: toolName })) {
      const r = await this.runHook(h, {
        event: "PostToolUse",
        tool: toolName,
        input,
        result: current.slice(0, 50_000),
        isError,
        cwd: this.cwd,
      });
      const decision = interpretDecision(r);
      if (decision.updatedResult !== undefined && updatedResult === undefined) {
        this.emitRewriteAudit(h, "PostToolUse", toolName, "result", current, decision.updatedResult);
        updatedResult = decision.updatedResult.slice(0, 50_000);
        current = updatedResult;
      }
      if (decision.feedback) feedback.push(decision.feedback);
      else if (r.stdout.trim() && decision.updatedResult === undefined) {
        feedback.push(r.stdout.trim());
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PostToolUse hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut)
        warnings.push(`PostToolUse hook "${hookLabel(h)}" timed out`);
    }
    return { feedback: feedback.join("\n") || undefined, updatedResult, warnings };
  }

  /**
   * Fires after a tool finishes with an error (failed result or thrown).
   * Matcher: tool name. Observational; hooks may append feedback or replace
   * the error text shown to the model (first `updatedResult` wins).
   */
  async runPostToolUseFailure(
    toolName: string,
    input: unknown,
    result: string,
  ): Promise<PostHookResult> {
    const warnings: string[] = [];
    const feedback: string[] = [];
    let current = result;
    let updatedResult: string | undefined;
    for (const h of this.matching("PostToolUseFailure", toolName, {
      tool: toolName,
    })) {
      const r = await this.runHook(h, {
        event: "PostToolUseFailure",
        tool: toolName,
        input,
        result: current.slice(0, 50_000),
        isError: true,
        cwd: this.cwd,
      });
      const decision = interpretDecision(r);
      if (decision.updatedResult !== undefined && updatedResult === undefined) {
        updatedResult = decision.updatedResult.slice(0, 50_000);
        current = updatedResult;
      }
      if (decision.feedback) feedback.push(decision.feedback);
      else if (r.stdout.trim() && decision.updatedResult === undefined) {
        feedback.push(r.stdout.trim());
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PostToolUseFailure hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) {
        warnings.push(`PostToolUseFailure hook "${hookLabel(h)}" timed out`);
      }
    }
    return { feedback: feedback.join("\n") || undefined, updatedResult, warnings };
  }

  /**
   * Fires when the agent is about to block on an interactive permission prompt.
   * Matcher: tool name. Observational only.
   */
  async runPermissionRequest(payload: {
    tool: string;
    input?: unknown;
    requestId: string;
    reason?: string;
  }): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.matching("PermissionRequest", payload.tool, {
      tool: payload.tool,
    })) {
      const r = await this.runHook(h, {
        event: "PermissionRequest",
        tool: payload.tool,
        input: payload.input,
        request_id: payload.requestId,
        reason: payload.reason,
        cwd: this.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PermissionRequest hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) {
        warnings.push(`PermissionRequest hook "${hookLabel(h)}" timed out`);
      }
    }
    return { warnings };
  }

  /**
   * Fires when a permission check resolves to deny (rule, user, or headless).
   * Matcher: tool name. Observational only — complements PostPermissionDecision.
   */
  async runPermissionDenied(payload: {
    tool: string;
    input?: unknown;
    reason?: string;
    scope: string;
    cause?: { kind: string; detail?: string; subject?: string };
  }): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.matching("PermissionDenied", payload.tool, {
      tool: payload.tool,
    })) {
      const r = await this.runHook(h, {
        event: "PermissionDenied",
        tool: payload.tool,
        input: payload.input,
        reason: payload.reason,
        scope: payload.scope,
        cause: payload.cause,
        cwd: this.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PermissionDenied hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) {
        warnings.push(`PermissionDenied hook "${hookLabel(h)}" timed out`);
      }
    }
    return { warnings };
  }

 /**
   * Fire after a permission decision is finalized (allow/deny/always*).
   * Observational only — cannot block. Payload carries decision / reason /
   * scope so auditors do not depend on telemetry.
   */
  async runPostPermissionDecision(payload: {
    tool: string;
    decision: string;
    reason?: string;
    scope: string;
    cause?: { kind: string; detail?: string; subject?: string };
    input?: unknown;
  }): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.matching("PostPermissionDecision", payload.tool, {
      tool: payload.tool,
    })) {
      const r = await this.runHook(h, {
        event: "PostPermissionDecision",
        tool: payload.tool,
        decision: payload.decision,
        reason: payload.reason,
        scope: payload.scope,
        cause: payload.cause,
        input: payload.input,
        cwd: this.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PostPermissionDecision hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) {
        warnings.push(`PostPermissionDecision hook "${hookLabel(h)}" timed out`);
      }
    }
    return { warnings };
  }

 /**
 * Run UserPromptSubmit hooks. The first hook that returns a rewritten
 * prompt wins; subsequent hooks see the rewritten text. A blocking hook
 * stops the prompt from reaching the model.
 */
  async runUserPromptSubmit(prompt: string): Promise<UserPromptHookResult> {
    const warnings: string[] = [];
    let current = prompt;
    let rewritten: string | undefined;
    for (const h of this.matching("UserPromptSubmit", "*", {})) {
      const r = await this.runHook(h, {
        event: "UserPromptSubmit",
        prompt: current,
        cwd: this.cwd,
      });
      const decision = interpretDecision(r);
      if (decision.action === "block") {
        return {
          action: "block",
          reason:
            decision.reason ??
            `blocked by UserPromptSubmit hook (${hookLabel(h)})`,
          warnings,
        };
      }
      const upsFailure = HookEngine.classifyFailure(r);
      if (upsFailure !== null && this.failClosedFor(h, "UserPromptSubmit")) {
        const reason = `UserPromptSubmit hook "${hookLabel(h)}" ${upsFailure} (failClosed)`;
        warnings.push(reason);
        return { action: "block", reason, warnings };
      }
      if (decision.rewrittenPrompt !== undefined && rewritten === undefined) {
        rewritten = decision.rewrittenPrompt;
        current = rewritten;
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `UserPromptSubmit hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut)
        warnings.push(`UserPromptSubmit hook "${hookLabel(h)}" timed out`);
    }
    return { action: "allow", rewrittenPrompt: rewritten, warnings };
  }

 /** Run PreCompact hooks. A blocking hook stops compaction. */
  async runPreCompact(
    trigger: "manual" | "auto",
    customInstructions?: string,
  ): Promise<PreHookResult> {
    const warnings: string[] = [];
    const extra: string[] = [];
    for (const h of this.matching("PreCompact", trigger, { trigger })) {
      const r = await this.runHook(h, {
        event: "PreCompact",
        trigger,
        custom_instructions: customInstructions,
        cwd: this.cwd,
      });
      const decision = interpretDecision(r);
      if (decision.action === "block") {
        return {
          action: "block",
          reason:
            decision.reason ?? `blocked by PreCompact hook (${hookLabel(h)})`,
          warnings,
        };
      }
      const pcFailure = HookEngine.classifyFailure(r);
      if (pcFailure !== null && this.failClosedFor(h, "PreCompact")) {
        const reason = `PreCompact hook "${hookLabel(h)}" ${pcFailure} (failClosed)`;
        warnings.push(reason);
        return { action: "block", reason, warnings };
      }
      if (typeof decision.additionalInstructions === "string") {
        const trimmed = decision.additionalInstructions.trim();
        if (trimmed.length > 0) extra.push(trimmed);
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PreCompact hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`PreCompact hook "${hookLabel(h)}" timed out`);
    }
    return {
      action: "allow",
      warnings,
      additionalInstructions: extra.length > 0 ? extra.join("\n\n") : undefined,
    };
  }

 /** Run PostCompact hooks. Cannot block; fire-and-forget feedback. */
  async runPostCompact(
    trigger: "manual" | "auto",
    compactSummary: string,
  ): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.matching("PostCompact", trigger, { trigger })) {
      const r = await this.runHook(h, {
        event: "PostCompact",
        trigger,
        compact_summary: compactSummary.slice(0, 50_000),
        cwd: this.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PostCompact hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`PostCompact hook "${hookLabel(h)}" timed out`);
    }
    return { warnings };
  }

 /** Run SessionEnd hooks (matcher: "*"). Observational — a block decision
  * cannot stop disposal, so only warnings are collected. Fire-and-forget. */
  async runSessionEnd(payload: { sessionId?: string } = {}): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.matching("SessionEnd", "*", payload)) {
      const r = await this.runHook(h, {
        event: "SessionEnd",
        session_id: payload.sessionId,
        cwd: this.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `SessionEnd hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`SessionEnd hook timed out`);
    }
    return { warnings };
  }

 /** Run SessionStart hooks (matcher: source). Fire-and-forget. */
  async runSessionStart(
    source: "startup" | "resume" | "clear" | "compact" | "fork",
  ): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.matching("SessionStart", source, { source })) {
      const r = await this.runHook(h, {
        event: "SessionStart",
        source,
        cwd: this.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `SessionStart hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`SessionStart hook "${hookLabel(h)}" timed out`);
    }
    return { warnings };
  }

 /**
   * Run SubagentStop hooks (matcher: agent_type). First blocking hook wins
   * (exit 2 or `{"decision":"block","reason":"..."}`), same contract as Stop.
   */
  async runSubagentStop(
    agentType: string,
    conclusion: string,
    extra: Record<string, unknown> = {},
  ): Promise<PreHookResult> {
    const warnings: string[] = [];
    const payload = {
      agent_type: agentType,
      conclusion: conclusion.slice(0, 50_000),
      ...extra,
    };
    const hooks = this.matching("SubagentStop", agentType, payload);
    if (hooks.length === 0) {
      return { action: "allow", warnings };
    }
    for (const h of hooks) {
      const r = await this.runHook(h, {
        event: "SubagentStop",
        cwd: this.cwd,
        ...payload,
      });
      const decision = interpretDecision(r);
      if (decision.action === "block") {
        return {
          action: "block",
          reason:
            decision.reason ??
            (r.stderr.trim() ||
              `blocked by SubagentStop hook (${hookLabel(h)})`),
          warnings,
        };
      }
      if (r.code !== 0 && r.code !== null && r.code !== 2) {
        warnings.push(
          `SubagentStop hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`SubagentStop hook timed out`);
    }
    return { action: "allow", warnings };
  }

  /**
   * Fires once per session after built-ins are wired (MCP, skills, prompts)
   * and before SessionStart. Matcher: "*" (no discriminator field).
   */
  async runSetup(payload: {
    resumed: boolean;
    sessionId?: string;
  }): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.matching("Setup", "*", payload)) {
      const r = await this.runHook(h, {
        event: "Setup",
        resumed: payload.resumed,
        session_id: payload.sessionId,
        cwd: this.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `Setup hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`Setup hook "${hookLabel(h)}" timed out`);
    }
    return { warnings };
  }

  /**
   * Fires when a sub-agent run begins (tools narrowed, cwd resolved).
   * Matcher: agent_type (explore|plan|worker|custom name).
   */
  async runSubagentStart(
    agentType: string,
    payload: Record<string, unknown>,
  ): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.matching("SubagentStart", agentType, {
      agent_type: agentType,
      ...payload,
    })) {
      const r = await this.runHook(h, {
        event: "SubagentStart",
        agent_type: agentType,
        cwd: this.cwd,
        ...payload,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `SubagentStart hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`SubagentStart hook timed out`);
    }
    return { warnings };
  }

  /**
   * Fires when a file was written or edited by a tool. Matcher: file path
   * (regex or exact). Intended for callers after successful writes.
   */
  async runFileChanged(payload: {
    path: string;
    change: "create" | "modify" | "delete";
    tool?: string;
  }): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.matching("FileChanged", payload.path, {
      path: payload.path,
    })) {
      const r = await this.runHook(h, {
        event: "FileChanged",
        path: payload.path,
        change: payload.change,
        tool: payload.tool,
        cwd: this.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `FileChanged hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`FileChanged hook timed out`);
    }
    return { warnings };
  }

  /**
   * Fires when the session working directory changes. Matcher: "*" unless
   * matchField is set on the hook entry.
   */
  async runCwdChanged(payload: {
    previous: string;
    next: string;
    reason?: string;
  }): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.matching("CwdChanged", "*", payload)) {
      const r = await this.runHook(h, {
        event: "CwdChanged",
        previous: payload.previous,
        next: payload.next,
        reason: payload.reason,
        cwd: this.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `CwdChanged hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`CwdChanged hook timed out`);
    }
    return { warnings };
  }

  /**
   * Fires when a linked git worktree is created for isolation. Matcher: "*"
   * or regex on branch name when matchField is `branch`.
   */
  async runWorktreeCreate(payload: {
    path: string;
    branch: string;
    baseRef: string;
    repoRoot: string;
    label?: string;
  }): Promise<SimpleHookResult> {
    const warnings: string[] = [];
    for (const h of this.matching("WorktreeCreate", payload.branch, payload)) {
      const r = await this.runHook(h, {
        event: "WorktreeCreate",
        ...payload,
        cwd: this.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `WorktreeCreate hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`WorktreeCreate hook timed out`);
    }
    return { warnings };
  }

 /** Fire-and-forget notification hooks (legacy). Prefer {@link runStop} for Stop. */
  async runSimple(
    event: "Notification" | "Stop",
    payload: Record<string, unknown>,
  ): Promise<void> {
    for (const h of this.matching(event, "*", payload)) {
      await this.runHook(h, { event, cwd: this.cwd, ...payload });
    }
  }

  /**
   * Run Stop hooks at the end of a prompt. First blocking hook wins (exit 2
   * or `{"decision":"block"}`); no hooks → allow. Payload should include
   * `stop_hook_active` so handlers avoid unresolvable loops.
   */
  async runStop(payload: Record<string, unknown> = {}): Promise<PreHookResult> {
    const warnings: string[] = [];
    const hooks = this.matching("Stop", "*", payload);
    if (hooks.length === 0) {
      return { action: "allow", warnings };
    }
    for (const h of hooks) {
      const r = await this.runHook(h, {
        event: "Stop",
        cwd: this.cwd,
        ...payload,
      });
      const decision = interpretDecision(r);
      if (decision.action === "block") {
        return {
          action: "block",
          reason:
            decision.reason ??
            (r.stderr.trim() ||
              `blocked by Stop hook (${hookLabel(h)})`),
          warnings,
        };
      }
      const stopFailure = HookEngine.classifyFailure(r);
      if (stopFailure !== null && this.failClosedFor(h, "Stop")) {
        const reason = `Stop hook "${hookLabel(h)}" ${stopFailure} (failClosed)`;
        warnings.push(reason);
        return { action: "block", reason, warnings };
      }
      if (r.code !== 0 && r.code !== null && r.code !== 2) {
        warnings.push(
          `Stop hook "${hookLabel(h)}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`Stop hook timed out`);
    }
    return { action: "allow", warnings };
  }

 /** Wire resolvers for the new handler types. */
  setResolvers(opts: HookResolvers): void {
    this.resolvers = { ...this.resolvers, ...opts };
  }

  /** Current resolvers (for built-in stopVerify and tests). */
  getResolvers(): HookResolvers {
    return this.resolvers;
  }

 // -------------------------------------------------------------------
 // Internals
 // -------------------------------------------------------------------

  /** Cap for one side of a rewrite audit preview. Inputs already persist in
   * the transcript (assistant tool_use) so this is not new exposure; the cap
   * keeps audit rows bounded and marks truncation. */
  private static readonly REWRITE_AUDIT_CAP = 2_000;

  /** Emit the `hook_rewrite` audit row for one rewrite step. Observation must
   * never change hook semantics — every failure is swallowed. */
  private emitRewriteAudit(
    hook: HookEntryConfig,
    hookEvent: HookEvent,
    tool: string,
    target: "input" | "result",
    before: unknown,
    after: unknown,
  ): void {
    if (!this.onExecution) return;
    const cap = (v: unknown): { text: string; truncated: boolean } => {
      let s: string;
      if (typeof v === "string") {
        s = v;
      } else {
        try {
          s = JSON.stringify(v) ?? "";
        } catch {
          s = String(v);
        }
      }
      return s.length > HookEngine.REWRITE_AUDIT_CAP
        ? { text: s.slice(0, HookEngine.REWRITE_AUDIT_CAP), truncated: true }
        : { text: s, truncated: false };
    };
    const b = cap(before);
    const a = cap(after);
    try {
      this.onExecution({
        type: "hook_rewrite",
        hookEvent,
        tool,
        hook: hookLabel(hook),
        ...(hook.provenance ? { provenance: hook.provenance } : {}),
        target,
        before: b.text,
        after: a.text,
        ...(b.truncated || a.truncated ? { truncated: true } : {}),
      });
    } catch {
      /* audit observation must never change hook semantics */
    }
  }

  private matching(
    event: HookEvent,
    discriminator: string,
    payload: Record<string, unknown>,
  ): HookEntry[] {
    return this.hooks[event].filter((h) => {
 // SessionStart / PreCompact / PostCompact / SubagentStop: matcher
 // is matched against the event's discriminator field.
      if (DEFAULT_MATCH_FIELD[event] || h.matchField) {
        const field = h.matchField ?? DEFAULT_MATCH_FIELD[event];
        const value = field ? payload[field] : discriminator;
        return matchDiscriminator(h.matcher, String(value ?? ""));
      }
 // PreToolUse / PostToolUse: matcher is a regex against the tool name.
 // UserPromptSubmit / Notification / Stop: "*" matches all.
      if (h.matcher === "*" || h.matcher === "") return true;
      try {
        return new RegExp(h.matcher).test(discriminator);
      } catch {
        return h.matcher === discriminator;
      }
    });
  }

  private async runHook(
    hook: HookEntry,
    payload: Record<string, unknown>,
  ): Promise<HookRawResult> {
    const beganAt = Date.now();
    const r = await dispatchHook(
      hook,
      payload,
      this.cwd,
      this.resolvers,
      (h) => this.trust.isTrusted(h),
      (cmd) => hashCommand(cmd).slice(0, 8),
      this.commandSandbox,
    );
    if (this.onExecution) {
      const subject = trustSubject(hook);
      const handlerType = hook.command
        ? "command"
        : hook.http
          ? "http"
          : hook.mcpTool
            ? "mcp_tool"
            : hook.prompt
              ? "prompt"
              : hook.agent
                ? "agent"
                : "unknown";
      try {
        this.onExecution({
          type: "hook_execution",
          hookEvent: payload.event as HookEvent,
          handlerType,
          outcome: r.untrusted === true
            ? "untrusted"
            : r.timedOut
              ? "timeout"
              : r.code === 0
                ? "ok"
                : r.code === 2
                  ? "blocked"
                  : "error",
          durationMs: Date.now() - beganAt,
          exitCode: r.code,
          ...(subject ? { subjectHash: hashCommand(subject) } : {}),
          ...(hook.provenance ? { provenance: hook.provenance } : {}),
          ...(typeof payload.tool === "string" ? { tool: payload.tool } : {}),
        });
      } catch {
        // Audit observation must never change hook semantics.
      }
    }
    if (r.untrusted) {
      // Warn once per untrusted subject (command string or http URL) so a guard
      // the user relies on doesn't go silently inactive.
      const subject = trustSubject(hook);
      if (subject && !this.warnedUntrusted.has(subject)) {
        this.warnedUntrusted.add(subject);
        this.onWarning?.(`${payload.event ?? "hook"} hook "${hookLabel(hook)}" skipped: ${r.stderr}`);
      }
    }
    return r;
  }
}

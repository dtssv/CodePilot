// Hook system: external scripts/handlers at agent lifecycle events
// (PreToolUse, PostToolUse, Stop, etc.) that observe or block tool execution.
// Exit 0 = OK; exit 2 = BLOCK (stderr = reason); other nonzero = warning.
// Handlers may emit JSON (decision, feedback, updatedInput, updatedResult, prompt).

import type { HooksConfig, HookEntryConfig } from "../types.js";
import { HookTrustStore, hashCommand, trustSubject } from "./hooks-trust.js";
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

export type HookEvent =
  | "PreToolUse"
  | "PostToolUse"
  | "PostToolUseFailure"
  | "PermissionRequest"
  | "PermissionDenied"
  | "PostPermissionDecision"
  | "UserPromptSubmit"
  | "PreCompact"
  | "PostCompact"
  | "SessionStart"
  | "SessionEnd"
  | "Setup"
  | "SubagentStart"
  | "SubagentStop"
  | "FileChanged"
  | "CwdChanged"
  | "WorktreeCreate"
  | "Notification"
  | "Stop";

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
 /** When set, command hooks run under this OS sandbox policy (opt-in via
  * config.hookSandbox). Undefined = legacy unsandboxed behaviour. */
  private commandSandbox?: import("../sandbox/sandbox.js").ResolvedSandbox;

  constructor(
    config: HooksConfig | undefined,
    private readonly cwd: string,
  ) {
    this.hooks = {
      SessionStart: config?.SessionStart ?? [],
      SessionEnd: config?.SessionEnd ?? [],
      Setup: config?.Setup ?? [],
      UserPromptSubmit: config?.UserPromptSubmit ?? [],
      PreToolUse: config?.PreToolUse ?? [],
      PostToolUse: config?.PostToolUse ?? [],
      PostToolUseFailure: config?.PostToolUseFailure ?? [],
      PermissionRequest: config?.PermissionRequest ?? [],
      PermissionDenied: config?.PermissionDenied ?? [],
      PostPermissionDecision: config?.PostPermissionDecision ?? [],
      PreCompact: config?.PreCompact ?? [],
      PostCompact: config?.PostCompact ?? [],
      SubagentStart: config?.SubagentStart ?? [],
      SubagentStop: config?.SubagentStop ?? [],
      FileChanged: config?.FileChanged ?? [],
      CwdChanged: config?.CwdChanged ?? [],
      WorktreeCreate: config?.WorktreeCreate ?? [],
      Notification: config?.Notification ?? [],
      Stop: config?.Stop ?? [],
    };
    this.trust = new HookTrustStore();
  }

  /** Enable OS-sandboxing of command hooks (opt-in). Pass the session's
   * resolved sandbox policy; undefined/`off` leaves hooks unsandboxed. */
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
            decision.reason ?? `blocked by PreToolUse hook (${h.command})`,
          warnings,
        };
      }
      // fail-closed: a hook that crashed, timed out, was not trusted, or
      // emitted non-empty invalid JSON must block instead of silently
      // allowing the tool. Empty stdout is a normal "no opinion" allow.
      const invalidJson = r.stdout.trim().length > 0 && extractJson(r.stdout) === null;
      const failed =
        r.timedOut ||
        (r.code !== null && r.code !== 0) ||
        r.untrusted === true ||
        invalidJson;
      if (h.failClosed === true && failed) {
        const detail = r.timedOut
          ? "timed out"
          : r.untrusted === true
            ? "not trusted"
            : r.code !== null && r.code !== 0
              ? `exited ${r.code}`
              : "returned invalid JSON";
        const reason = `PreToolUse hook "${h.command ?? h.http ?? "hook"}" ${detail} (failClosed)`;
        warnings.push(reason);
        return { action: "block", reason, warnings };
      }
      if (decision.updatedInput !== undefined && updated === undefined) {
        updated = decision.updatedInput;
        current = updated;
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PreToolUse hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut)
        warnings.push(`PreToolUse hook "${h.command}" timed out`);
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
        updatedResult = decision.updatedResult.slice(0, 50_000);
        current = updatedResult;
      }
      if (decision.feedback) feedback.push(decision.feedback);
      else if (r.stdout.trim() && decision.updatedResult === undefined) {
        feedback.push(r.stdout.trim());
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PostToolUse hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut)
        warnings.push(`PostToolUse hook "${h.command}" timed out`);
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
          `PostToolUseFailure hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) {
        warnings.push(`PostToolUseFailure hook "${h.command}" timed out`);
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
          `PermissionRequest hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) {
        warnings.push(`PermissionRequest hook "${h.command}" timed out`);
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
        cwd: this.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PermissionDenied hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) {
        warnings.push(`PermissionDenied hook "${h.command}" timed out`);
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
        input: payload.input,
        cwd: this.cwd,
      });
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PostPermissionDecision hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) {
        warnings.push(`PostPermissionDecision hook "${h.command}" timed out`);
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
            `blocked by UserPromptSubmit hook (${h.command})`,
          warnings,
        };
      }
      if (decision.rewrittenPrompt !== undefined && rewritten === undefined) {
        rewritten = decision.rewrittenPrompt;
        current = rewritten;
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `UserPromptSubmit hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut)
        warnings.push(`UserPromptSubmit hook "${h.command}" timed out`);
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
            decision.reason ?? `blocked by PreCompact hook (${h.command})`,
          warnings,
        };
      }
      if (typeof decision.additionalInstructions === "string") {
        const trimmed = decision.additionalInstructions.trim();
        if (trimmed.length > 0) extra.push(trimmed);
      }
      if (r.code !== 0 && r.code !== null) {
        warnings.push(
          `PreCompact hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`PreCompact hook "${h.command}" timed out`);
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
          `PostCompact hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`PostCompact hook "${h.command}" timed out`);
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
          `SessionEnd hook "${h.command ?? h.prompt ?? h.agent ?? h.http ?? "handler"}" exited ${r.code}: ${r.stderr.trim()}`,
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
          `SessionStart hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`SessionStart hook "${h.command}" timed out`);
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
              `blocked by SubagentStop hook (${h.command ?? h.prompt ?? h.agent ?? h.http ?? "handler"})`),
          warnings,
        };
      }
      if (r.code !== 0 && r.code !== null && r.code !== 2) {
        warnings.push(
          `SubagentStop hook "${h.command ?? h.prompt ?? "handler"}" exited ${r.code}: ${r.stderr.trim()}`,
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
          `Setup hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
        );
      }
      if (r.timedOut) warnings.push(`Setup hook "${h.command}" timed out`);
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
          `SubagentStart hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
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
          `FileChanged hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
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
          `CwdChanged hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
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
          `WorktreeCreate hook "${h.command}" exited ${r.code}: ${r.stderr.trim()}`,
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
              `blocked by Stop hook (${h.command ?? h.prompt ?? h.agent ?? h.http ?? "handler"})`),
          warnings,
        };
      }
      if (r.code !== 0 && r.code !== null && r.code !== 2) {
        warnings.push(
          `Stop hook "${h.command ?? h.prompt ?? "handler"}" exited ${r.code}: ${r.stderr.trim()}`,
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
    const r = await dispatchHook(
      hook,
      payload,
      this.cwd,
      this.resolvers,
      (h) => this.trust.isTrusted(h),
      (cmd) => hashCommand(cmd).slice(0, 8),
      this.commandSandbox,
    );
    if (r.untrusted) {
      // Warn once per untrusted subject (command string or http URL) so a guard
      // the user relies on doesn't go silently inactive.
      const subject = trustSubject(hook);
      if (subject && !this.warnedUntrusted.has(subject)) {
        this.warnedUntrusted.add(subject);
        const label = hook.command ?? hook.http ?? subject;
        this.onWarning?.(`${payload.event ?? "hook"} hook "${label}" skipped: ${r.stderr}`);
      }
    }
    return r;
  }
}

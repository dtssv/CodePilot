// Single-hook execution mechanics: how one hook runs. Owns the trust store,
// handler resolvers, the command sandbox policy, and all execution observation
// (hook_execution / hook_rewrite audit rows, once-per-subject untrusted
// warnings). The engine owns event semantics; this module owns everything
// that must stay identical no matter which event fired.

import type { Event } from "@codepilot/contracts/events.js";
import type { HookEntryConfig } from "@codepilot/contracts/hooks.js";
import { HookTrustStore, hashCommand, trustSubject, bindScriptContent } from "./hooks-trust.js";
import { dispatchHook, type HookResolvers, type HookRawResult, extractJson } from "./hooks-handlers.js";
import { hookLabel, type HookEntry, type HookEvent } from "./hookEvents.js";

/** Effect channels a hook decision can carry — anything beyond a bare allow. */
function effectIntent(r: HookRawResult): string[] {
  const intents: string[] = [];
  if (r.code === 2) intents.push("exit-2 block");
  const json = extractJson(r.stdout);
  if (json) {
    if (json.decision === "block") intents.push("decision:block");
    // Adjudication vocabulary (PermissionCheck): settling a decision in either
    // direction is an effect — `ask` alone is the no-opinion there.
    if (json.decision === "deny") intents.push("decision:deny");
    if (json.decision === "allow") intents.push("decision:allow");
    if ("updatedInput" in json) intents.push("updatedInput rewrite");
    if (typeof json.prompt === "string") intents.push("prompt rewrite");
    if (typeof json.updatedResult === "string") intents.push("updatedResult rewrite");
    if (typeof json.feedback === "string") intents.push("feedback injection");
    if (typeof json.additionalInstructions === "string") intents.push("instructions injection");
  }
  return intents;
}

/** Observer hooks run for visibility only: every effect channel is
 * neutralized AFTER the audit recorded what the hook actually emitted. The
 * engine downstream sees a clean no-opinion — blocks, rewrites, crashes, and
 * timeouts alike — so observer failure modes can never reshape the run. */
function neutralizeObserverResult(r: HookRawResult): HookRawResult {
  return { code: 0, stdout: "", stderr: r.stderr, timedOut: false, untrusted: r.untrusted };
}

export class HookRunner {
  private trust = new HookTrustStore();
 /** Optional resolvers for non-command/http handler types. Wired by the
 * session when MCP, provider, or sub-agent infrastructure is available. */
  private resolvers: HookResolvers = {};
 /** Told once per command about hooks skipped as untrusted, so a guard the
 * user relies on doesn't go silently inactive. */
  onWarning?: (message: string) => void;
  private warnedUntrusted = new Set<string>();
 /** When set, command hooks run under this OS sandbox policy. Undefined means
  * no sandbox policy was wired by the host. */
  private commandSandbox?: import("@codepilot/sandbox/sandbox.js").ResolvedSandbox;
  /** Execution observer used by Session to persist a redaction-safe hook audit. */
  onExecution?: (
    e:
      | Extract<Event, { type: "hook_execution" }>
      | Extract<Event, { type: "hook_rewrite" }>,
  ) => void;

  constructor(private readonly cwd: string) {}

  /** Pass the session's resolved sandbox policy for command hooks;
   * undefined/`off` leaves hooks unsandboxed. */
  setCommandSandbox(policy: import("@codepilot/sandbox/sandbox.js").ResolvedSandbox | undefined): void {
    this.commandSandbox = policy && policy.mode !== "off" ? policy : undefined;
  }

  /** Set the trust file path (typically `<cwd>/.codepilot/hook_trust.json`).
   * When set, command and http hooks are gated on hash approval. Call
   * `loadTrustedHashes` after setting this. */
  setTrustFile(path: string): void {
    this.trust = new HookTrustStore(path, false, this.cwd);
  }

  /** Explicit ungated execution for tests and embedders — a conscious act,
   * distinct from never wiring trust, which fails closed. */
  setTrustInert(): void {
    this.trust = new HookTrustStore(null, true, this.cwd);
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

  /** Wire resolvers for the new handler types. */
  setResolvers(opts: HookResolvers): void {
    this.resolvers = { ...this.resolvers, ...opts };
  }

  /** Current resolvers (for built-in stopVerify and tests). */
  getResolvers(): HookResolvers {
    return this.resolvers;
  }

 /** Cap for one side of a rewrite audit preview. Inputs already persist in
   * the transcript (assistant tool_use) so this is not new exposure; the cap
   * keeps audit rows bounded and marks truncation. */
  private static readonly REWRITE_AUDIT_CAP = 2_000;

  /** Emit the `hook_rewrite` audit row for one rewrite step. Observation must
   * never change hook semantics — every failure is swallowed. */
  emitRewriteAudit(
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
      return s.length > HookRunner.REWRITE_AUDIT_CAP
        ? { text: s.slice(0, HookRunner.REWRITE_AUDIT_CAP), truncated: true }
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


  async runHook(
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
      (cmd) => hashCommand(bindScriptContent(cmd, this.cwd)).slice(0, 8),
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
          ...(subject ? { subjectHash: hashCommand(bindScriptContent(subject, this.cwd)) } : {}),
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
    if (hook.mode === "observer" && !r.untrusted) {
      const intents = effectIntent(r);
      if (intents.length > 0) {
        this.onWarning?.(
          `${payload.event ?? "hook"} observer hook "${hookLabel(hook)}" attempted ${intents.join(", ")} — ignored (observer mode)`,
        );
      }
      if (intents.length > 0 || r.timedOut || (r.code !== 0 && r.code !== null)) {
        return neutralizeObserverResult(r);
      }
      // Clean no-opinion output passes through untouched — nothing to neutralize.
      if (!extractJson(r.stdout)) return r;
      return neutralizeObserverResult(r);
    }
    return r;
  }

}

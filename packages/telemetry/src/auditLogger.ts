// Structured audit writer. Subscribes to the session event stream and
// appends redacted records through the chain format in auditChain.ts.
// Writes never throw into the caller (audit must not break the agent).

import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Event } from "@codepilot/contracts/events.js";
import type { ToolInvocationInfo } from "@codepilot/contracts/blocks.js";
import { redactSecrets, type RedactionPattern } from "@codepilot/trust/redact.js";
import { auditFileFor, chainedAppend, type AuditRecord } from "./auditChain.js";

/** Pull a short, secret-free summary of a tool's primary argument. */
function summariseInput(input: unknown): string | undefined {
  if (input == null || typeof input !== "object") return undefined;
  const o = input as Record<string, unknown>;
  for (const key of ["command", "path", "file_path", "pattern", "query", "url", "objective", "description"]) {
    const v = o[key];
    if (typeof v === "string" && v.trim() !== "") {
      const flat = v.replace(/\s+/g, " ").trim();
      return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat;
    }
  }
  return undefined;
}

/**
 * Append-only structured audit logger. Subscribe {@link onEvent} to a
 * session's event stream. Writes never throw into the caller (audit must not
 * break the agent).

 */
export class AuditLogger {
  private readonly sessionId: string;
  private readonly file: string;
  private warned = false;
  /** Serializes fire-and-forget writes so audit order follows event order. */
  private writeQueue: Promise<void> = Promise.resolve();
  /** Deployment redaction patterns applied on top of the built-in floor. */
  private readonly redactPatterns?: readonly RedactionPattern[] | undefined;
  /** Remembers tool names + invocation metadata by call id for result correlation. */
  private readonly callInfo = new Map<string, { name: string; invocation?: ToolInvocationInfo | undefined }>();

  constructor(
    sessionId: string,
    opts: {
      dir?: string | undefined;
      file?: string | undefined;
      redactPatterns?: readonly RedactionPattern[] | undefined;
    } = {},
  ) {
    this.sessionId = sessionId;
    this.redactPatterns = opts.redactPatterns;
    this.file = opts.file ?? (opts.dir ? join(opts.dir, `${new Date().toISOString().slice(0, 10)}.jsonl`) : auditFileFor());
  }

  /** Event-stream sink. Safe to pass directly to `session.subscribe`. Sub-agent
   * relay wrappers are unfolded recursively so the audit trail covers the real
   * tool executions inside sub-agents, while retaining only input-free causal ids. */
  onEvent = (e: Event): void => {
    for (const rec of this.toRecords(e)) {
      this.writeQueue = this.writeQueue.then(() => this.write(rec));
    }
  };

  /** Wait for queued audit writes. Primarily for tests and graceful shutdown. */
  async flushWrites(): Promise<void> {
    await this.writeQueue;
  }

  /** Apply the built-in secret floor (plus any deployment patterns) to a
   * short audit string. The primary-argument summary can carry a credential
   * embedded in a command (e.g. an Authorization header), so it is never
   * written raw. */
  private redact(text: string | undefined): string | undefined {
    if (text === undefined) return undefined;
    return redactSecrets(text, this.redactPatterns);
  }

  private toRecords(
    e: Event,
    scope?: {
      subagentSessionId: string;
      subagentParentSessionId?: string | undefined;
      subagentParentToolCallId?: string | undefined;
    },
  ): AuditRecord[] {
    const currentScope =
      e.type === "subagent" && e.sessionId !== undefined
        ? {
            subagentSessionId: e.sessionId,
            ...(scope?.subagentSessionId ? { subagentParentSessionId: scope.subagentSessionId } : {}),
            ...((e.parentToolCallId ?? scope?.subagentParentToolCallId)
              ? {
                  subagentParentToolCallId: e.parentToolCallId ?? scope?.subagentParentToolCallId,
                }
              : {}),
          }
        : scope;
    const rec = this.toRecord(e, currentScope);
    const out = rec ? [rec] : [];
    if (e.type === "subagent" && e.event) {
      out.push(...this.toRecords(e.event, currentScope));
    }
    return out;
  }

  private scopeFields(scope?: {
    subagentSessionId: string;
    subagentParentSessionId?: string | undefined;
    subagentParentToolCallId?: string | undefined;
  }): Pick<AuditRecord, "subagentSessionId" | "subagentParentSessionId" | "subagentParentToolCallId"> {
    return scope
      ? {
          subagentSessionId: scope.subagentSessionId,
          ...(scope.subagentParentSessionId ? { subagentParentSessionId: scope.subagentParentSessionId } : {}),
          ...(scope.subagentParentToolCallId ? { subagentParentToolCallId: scope.subagentParentToolCallId } : {}),
        }
      : {};
  }

  private toRecord(
    e: Event,
    scope?: {
      subagentSessionId: string;
      subagentParentSessionId?: string | undefined;
      subagentParentToolCallId?: string | undefined;
    },
  ): AuditRecord | null {
    const ts = new Date().toISOString();
    const scopeKey = `${scope?.subagentSessionId ?? "main"}:`;
    switch (e.type) {
      case "tool_call":
        this.callInfo.set(`${scopeKey}${e.id}`, {
          name: e.name,
          ...(e.invocation ? { invocation: e.invocation } : {}),
        });
        return {
          ts,
          sessionId: this.sessionId,
          type: "tool_call",
          tool: e.name,
          toolCallId: e.id,
          input: this.redact(summariseInput(e.input)),
          ...(e.invocation ? { invocation: e.invocation } : {}),
          ...this.scopeFields(scope),
        };
      case "tool_result": {
        const info = this.callInfo.get(`${scopeKey}${e.toolCallId}`);
        return {
          ts,
          sessionId: this.sessionId,
          type: "tool_result",
          tool: info?.name,
          toolCallId: e.toolCallId,
          isError: e.isError === true,
          resultChars: typeof e.content === "string" ? e.content.length : undefined,
          ...((e.invocation ?? info?.invocation) ? { invocation: e.invocation ?? info?.invocation } : {}),
          ...(e.error ? { toolError: e.error } : {}),
          ...this.scopeFields(scope),
        };
      }
      case "tool_invocation": {
        const explicitScope = {
          ...((e.subagentSessionId ?? scope?.subagentSessionId)
            ? {
                subagentSessionId: e.subagentSessionId ?? scope?.subagentSessionId,
              }
            : {}),
          ...((e.subagentParentSessionId ?? scope?.subagentParentSessionId)
            ? {
                subagentParentSessionId: e.subagentParentSessionId ?? scope?.subagentParentSessionId,
              }
            : {}),
          ...((e.subagentParentToolCallId ?? scope?.subagentParentToolCallId)
            ? {
                subagentParentToolCallId: e.subagentParentToolCallId ?? scope?.subagentParentToolCallId,
              }
            : {}),
        };
        return {
          ts,
          sessionId: this.sessionId,
          type: "tool_invocation",
          tool: e.name,
          invocationId: e.invocationId,
          ...(e.parentToolCallId ? { parentToolCallId: e.parentToolCallId } : {}),
          ...explicitScope,
          phase: e.phase,
          isError: e.ok === false,
          ...(e.invocation ? { invocation: e.invocation } : {}),
          ...(e.error ? { toolError: e.error } : {}),
          ...(e.durationMs !== undefined ? { durationMs: e.durationMs } : {}),
        };
      }
      default:
        return this.toNonToolRecord(e, ts, scope);
    }
  }

  private toNonToolRecord(
    e: Event,
    ts: string,
    scope?: {
      subagentSessionId: string;
      subagentParentSessionId?: string | undefined;
      subagentParentToolCallId?: string | undefined;
    },
  ): AuditRecord | null {
    switch (e.type) {
      case "permission_decision":
        return {
          ts,
          sessionId: this.sessionId,
          type: "permission_decision",
          tool: e.tool,
          ...(e.toolCallId ? { toolCallId: e.toolCallId } : {}),
          invocationId: e.invocationId,
          decision: e.decision,
          decisionSource: e.source,
          decisionScope: e.scope,
          ...(e.reason ? { reason: this.redact(e.reason) } : {}),
          ...(e.cause ? { cause: e.cause } : {}),
          ...(e.matrixStep ? { matrixStep: e.matrixStep } : {}),
          policyVersion: e.policyVersion,
          ...(e.inputHash ? { inputHash: e.inputHash } : {}),
        };
      case "hook_execution":
        return {
          ts,
          sessionId: this.sessionId,
          type: "hook_execution",
          hookEvent: e.hookEvent,
          handlerType: e.handlerType,
          outcome: e.outcome,
          durationMs: e.durationMs,
          exitCode: e.exitCode,
          ...(e.subjectHash ? { subjectHash: e.subjectHash } : {}),
          ...(e.provenance ? { provenance: e.provenance } : {}),
          ...(e.tool ? { tool: e.tool } : {}),
        };
      case "hook_rewrite":
        return {
          ts,
          sessionId: this.sessionId,
          type: "hook_rewrite",
          hookEvent: e.hookEvent,
          ...(e.tool ? { tool: e.tool } : {}),
          ...(e.provenance ? { provenance: e.provenance } : {}),
          rewriteTarget: e.target,
          rewriteHook: e.hook,
          rewriteTruncated: e.truncated === true,
          rewriteBeforeChars: e.before.length,
          rewriteAfterChars: e.after.length,
        };
      case "request":
        return {
          ts,
          sessionId: this.sessionId,
          type: "request",
          durationMs: e.durationMs,
          ttftMs: e.ttftMs,
          model: e.model,
          provider: e.provider,
          inputTokens: e.inputTokens,
          outputTokens: e.outputTokens,
          cacheReadTokens: e.cacheReadTokens,
          cacheWriteTokens: e.cacheWriteTokens,
          ok: e.ok,
          failureKind: e.failureKind,
          ...(e.systemNoticeIds?.length ? { systemNoticeIds: [...e.systemNoticeIds] } : {}),
        };
      case "system_notice":
        return {
          ts,
          sessionId: this.sessionId,
          type: "system_notice",
          noticeId: e.id,
          noticeKind: e.kind,
        };
      case "content_replacement":
        return {
          ts,
          sessionId: this.sessionId,
          type: "content_replacement",
          ownerId: e.ownerId,
          target: e.target,
          artifactRef: e.artifactRef,
          bytes: e.bytes,
          ...(e.tool ? { tool: e.tool } : {}),
        };
      case "net_proxy":
        return {
          ts,
          sessionId: this.sessionId,
          type: "net_proxy",
          netProxyKind: e.kind,
          host: e.host,
          ...(e.port !== undefined ? { port: e.port } : {}),
          ...(e.header !== undefined ? { header: e.header } : {}),
          ...(e.source !== undefined ? { secretSource: e.source } : {}),
          ...(e.attempts !== undefined ? { attempts: e.attempts } : {}),
          ...(e.failures !== undefined ? { failures: e.failures } : {}),
        };
      case "compaction_diagnostic":
        return {
          ts,
          sessionId: this.sessionId,
          type: "compaction_diagnostic",
          trigger: e.trigger,
          compactionPhase: e.phase,
          implementation: e.implementation,
          reason: this.redact(e.reason.slice(0, 500)),
          ...(e.tokensBefore !== undefined ? { tokensBefore: e.tokensBefore } : {}),
          ...(e.tokensAfter !== undefined ? { tokensAfter: e.tokensAfter } : {}),
          ...(e.cachePreserved !== undefined ? { cachePreserved: e.cachePreserved } : {}),
          ...(e.fallbackLevel !== undefined ? { fallbackLevel: e.fallbackLevel } : {}),
          ...(e.summaryFailure
            ? {
                summaryFailure: {
                  ...e.summaryFailure,
                  detail: this.redact(e.summaryFailure.detail.slice(0, 500)) ?? "",
                },
              }
            : {}),
          ...(e.rungs
            ? {
                compactionRungs: e.rungs.map((r) => ({
                  ...r,
                  reason: this.redact(r.reason.slice(0, 300)) ?? "",
                })),
              }
            : {}),
          ...this.scopeFields(scope),
        };
      case "error":
        return {
          ts,
          sessionId: this.sessionId,
          type: "error",
          message: this.redact(e.message.slice(0, 500)),
        };
      case "compaction":
        return { ts, sessionId: this.sessionId, type: "compaction" };
      default:
        return null; // message / message_delta / status / usage / plan etc. are not audited
    }
  }

  private async write(rec: AuditRecord): Promise<void> {
    try {
      await mkdir(dirname(this.file), { recursive: true });
      await chainedAppend(this.file, rec);
    } catch (err) {
      if (!this.warned) {
        this.warned = true;
        process.stderr.write(`[audit] write failed (further errors suppressed): ${(err as Error).message}\n`);
      }
    }
  }
}

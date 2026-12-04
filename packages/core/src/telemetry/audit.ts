// Structured audit log. Records tool calls, outcomes and errors as
// append-only JSONL under `~/.codepilot/audit/<YYYY-MM-DD>.jsonl`.
// Driven by the session event stream so it captures every call; inputs/outputs
// are redacted through the secret floor.

import { appendFile, mkdir, readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { Event, HookEventName, HookExecutionOutcome, HookProvenance, ToolErrorInfo, ToolInvocationInfo } from "../types.js";
import type { ProviderFailureKind } from "../providers/types.js";
import { redactSecrets, type RedactionPattern } from "../permissions/redact.js";

/** One structured audit record (JSONL line). */
export interface AuditRecord {
 /** ISO-8601 timestamp. */
  ts: string;
  sessionId: string;
  type: "tool_call" | "tool_result" | "tool_invocation" | "hook_execution" | "hook_rewrite" | "request" | "system_notice" | "content_replacement" | "error" | "compaction";
 /** Tool name for tool_call / tool_result records. */
  tool?: string;
 /** Short, redaction-safe summary of the primary argument. */
  input?: string;
 /** Opaque id correlating a tool_call with its tool_result. */
  toolCallId?: string;
 /** hook_rewrite rows: what was rewritten, by which hook, sizes only —
  * content stays in the session JSONL so this pipeline stays input-free. */
  rewriteTarget?: "input" | "result";
  rewriteHook?: string;
  rewriteTruncated?: boolean;
  rewriteBeforeChars?: number;
  rewriteAfterChars?: number;
 /** True when the tool returned / threw an error. */
  isError?: boolean;
 /** Length of the (already-redacted) result text. */
  resultChars?: number;
 /** Free-form message for error records. */
  message?: string;
  /** Canonical tool origin for tool lifecycle records. */
  invocation?: ToolInvocationInfo;
  /** Structured tool failure metadata when the result carries it. */
  toolError?: ToolErrorInfo;
  /** Provider request metadata for `request` records. These records contain
   * telemetry only — never prompt or completion content. */
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  ttftMs?: number;
  ok?: boolean;
  failureKind?: ProviderFailureKind;
  /** Durable system-notice delivery evidence; ids only, never notice text. */
  systemNoticeIds?: string[];
  noticeId?: string;
  noticeKind?: string;
  /** Nested invocation correlation fields for tool lifecycle records. */
  invocationId?: string;
  parentToolCallId?: string;
  /** Sub-agent correlation for a relayed tool row; ids only, never objective/input. */
  subagentSessionId?: string;
  subagentParentSessionId?: string;
  subagentParentToolCallId?: string;
  phase?: "started" | "finished";
  durationMs?: number;
  /** Artifact offload metadata for `content_replacement` records. */
  ownerId?: string;
  target?: "tool_result" | "image" | "tool_call_input";
  artifactRef?: string;
  bytes?: number;
  /** Hook execution metadata for `hook_execution` records. */
  hookEvent?: HookEventName;
  handlerType?: "command" | "http" | "mcp_tool" | "prompt" | "agent" | "unknown";
  outcome?: HookExecutionOutcome;
  exitCode?: number | null;
  subjectHash?: string;
  provenance?: HookProvenance;
}

/** Where the audit log lives. */
export function auditDir(): string {
  return join(homedir(), ".codepilot", "audit");
}

function auditFileFor(date = new Date()): string {
  const day = date.toISOString().slice(0, 10); // YYYY-MM-DD
  return join(auditDir(), `${day}.jsonl`);
}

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
  private readonly redactPatterns?: readonly RedactionPattern[];
 /** Remembers tool names + invocation metadata by call id for result correlation. */
  private readonly callInfo = new Map<string, { name: string; invocation?: ToolInvocationInfo }>();

  constructor(sessionId: string, opts: { dir?: string; file?: string; redactPatterns?: readonly RedactionPattern[] } = {}) {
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
      subagentParentSessionId?: string;
      subagentParentToolCallId?: string;
    },
  ): AuditRecord[] {
    const currentScope = e.type === "subagent" && e.sessionId !== undefined
      ? {
          subagentSessionId: e.sessionId,
          ...(scope?.subagentSessionId ? { subagentParentSessionId: scope.subagentSessionId } : {}),
          ...(e.parentToolCallId ?? scope?.subagentParentToolCallId
            ? { subagentParentToolCallId: e.parentToolCallId ?? scope?.subagentParentToolCallId }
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
    subagentParentSessionId?: string;
    subagentParentToolCallId?: string;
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
      subagentParentSessionId?: string;
      subagentParentToolCallId?: string;
    },
  ): AuditRecord | null {
    const ts = new Date().toISOString();
    const scopeKey = `${scope?.subagentSessionId ?? "main"}:`;
    switch (e.type) {
      case "tool_call":
        this.callInfo.set(`${scopeKey}${e.id}`, { name: e.name, ...(e.invocation ? { invocation: e.invocation } : {}) });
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
          ...(e.invocation ?? info?.invocation ? { invocation: e.invocation ?? info?.invocation } : {}),
          ...(e.error ? { toolError: e.error } : {}),
          ...this.scopeFields(scope),
        };
      }
      case "tool_invocation": {
        const explicitScope = {
          ...(e.subagentSessionId ?? scope?.subagentSessionId
            ? { subagentSessionId: e.subagentSessionId ?? scope?.subagentSessionId }
            : {}),
          ...(e.subagentParentSessionId ?? scope?.subagentParentSessionId
            ? { subagentParentSessionId: e.subagentParentSessionId ?? scope?.subagentParentSessionId }
            : {}),
          ...(e.subagentParentToolCallId ?? scope?.subagentParentToolCallId
            ? { subagentParentToolCallId: e.subagentParentToolCallId ?? scope?.subagentParentToolCallId }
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
      case "error":
        return { ts, sessionId: this.sessionId, type: "error", message: this.redact(e.message.slice(0, 500)) };
      case "compaction":
        return { ts, sessionId: this.sessionId, type: "compaction" };
      default:
        return null; // message / message_delta / status / usage / plan etc. are not audited
    }
  }

  private async write(rec: AuditRecord): Promise<void> {
    try {
      await mkdir(dirname(this.file), { recursive: true });
      await appendFile(this.file, `${JSON.stringify(rec)}\n`, "utf-8");
    } catch (err) {
      if (!this.warned) {
        this.warned = true;
        process.stderr.write(`[audit] write failed (further errors suppressed): ${(err as Error).message}\n`);
      }
    }
  }
}

/**
 * Read audit records, newest-day first by default. Used for export / review.
 * `sessionId` filters to one session; `limit` caps the returned count.
 */
export async function readAuditLog(
  opts: { dir?: string; sessionId?: string; limit?: number } = {},
): Promise<AuditRecord[]> {
  const dir = opts.dir ?? auditDir();
  if (!existsSync(dir)) return [];
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl")).sort().reverse();
  } catch {
    return [];
  }
  const out: AuditRecord[] = [];
  for (const f of files) {
    let text: string;
    try {
      text = await readFile(join(dir, f), "utf-8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let rec: AuditRecord;
      try {
        rec = JSON.parse(line) as AuditRecord;
      } catch {
        continue; // tolerate a torn final line
      }
      if (opts.sessionId && rec.sessionId !== opts.sessionId) continue;
      out.push(rec);
      if (opts.limit && out.length >= opts.limit) return out;
    }
  }
  return out;
}

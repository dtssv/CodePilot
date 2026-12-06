// Structured audit log. Records tool calls, outcomes and errors as
// append-only JSONL under `~/.codepilot/audit/<YYYY-MM-DD>.jsonl`.
// Driven by the session event stream so it captures every call; inputs/outputs
// are redacted through the secret floor.

import { createHash } from "node:crypto";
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
  type: "tool_call" | "tool_result" | "tool_invocation" | "hook_execution" | "hook_rewrite" | "request" | "system_notice" | "content_replacement" | "error" | "compaction" | "net_proxy";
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
  /** Per-file monotonic sequence and rolling tamper-evidence hash, assigned at
   * append time. Absent on records written before chaining existed — those
   * form an unverifiable legacy prefix that verification reports but tolerates. */
  seq?: number;
  chain?: string;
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
  /** Egress-proxy control evidence for `net_proxy` records. Host/counters
   * only — never secret values, command strings, or request content. */
  netProxyKind?: "refusal" | "tunnel" | "secret_failure";
  host?: string;
  port?: number;
  header?: string;
  secretSource?: "env" | "command";
  attempts?: number;
  failures?: number;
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
      await chainedAppend(this.file, rec);
    } catch (err) {
      if (!this.warned) {
        this.warned = true;
        process.stderr.write(`[audit] write failed (further errors suppressed): ${(err as Error).message}\n`);
      }
    }
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

/** Rolling chain state for one audit file. `seq`/`chain` describe the last
 * intact chained line observed (or appended); `loaded` becomes true once the
 * file tail has been recovered, so a process never re-reads it per record. */
interface FileChainState {
  loaded: boolean;
  seq: number;
  chain: string;
  queue: Promise<void>;
}

const fileChains = new Map<string, FileChainState>();

function chainStateFor(file: string): FileChainState {
  let s = fileChains.get(file);
  if (!s) {
    s = { loaded: false, seq: 0, chain: "genesis", queue: Promise.resolve() };
    fileChains.set(file, s);
  }
  return s;
}

function hashRecord(chain: string, rec: AuditRecord): string {
  return createHash("sha256").update(`${chain}\n${stableStringify(rec)}`).digest("hex");
}

/** Recover the chain position from the last intact chained line. Torn or
 * legacy (chainless) lines do not advance the position: a crash-torn tail must
 * not poison the chain, and a legacy prefix is simply unverifiable history. */
async function recoverChain(file: string, s: FileChainState): Promise<void> {
  try {
    const text = await readFile(file, "utf-8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as AuditRecord;
        if (typeof rec.seq === "number" && typeof rec.chain === "string") {
          s.seq = rec.seq;
          s.chain = rec.chain;
        }
      } catch {
        /* torn line — chain position stays before it */
      }
    }
  } catch {
    /* missing file starts at genesis */
  }
  s.loaded = true;
}

/** Append one record with seq/chain assigned under a per-file queue, so
 * concurrent AuditLogger instances in this process cannot interleave the
 * sequence. Cross-process writers can still fork the chain; verification
 * reports the break as an anomaly, which is the conservative direction for a
 * tamper-evidence trail. */
function chainedAppend(file: string, rec: AuditRecord): Promise<void> {
  const s = chainStateFor(file);
  const task = s.queue.then(async () => {
    if (!s.loaded) await recoverChain(file, s);
    rec.seq = s.seq + 1;
    rec.chain = hashRecord(s.chain, rec);
    await appendFile(file, `${JSON.stringify(rec)}\n`, "utf-8");
    s.seq = rec.seq;
    s.chain = rec.chain;
  });
  s.queue = task.catch(() => undefined);
  return task;
}

/** Per-file chain verification verdict. */
export interface AuditChainReport {
  file: string;
  lines: number;
  /** Lines carrying chain fields whose hashes verified in order. */
  verified: number;
  /** Chainless lines written before chaining existed (verifiable-in-principle: no). */
  legacy: number;
  /** Unparseable lines — possible crash tears, possible tampering; always reported. */
  torn: number;
  ok: boolean;
  /** 1-based line number of the first chain violation, when any. */
  firstBreak?: { line: number; reason: string };
}

/**
 * Recompute every chain in the audit directory and report violations. Legacy
 * and torn lines are tolerated but counted; a chained line whose hash does not
 * match its position — edited, reordered, or inserted — is a break. `ok` is
 * true when no chained line violates the chain (legacy/torn lines do not fail
 * verification on their own).
 */
export async function verifyAuditChain(opts: { dir?: string } = {}): Promise<AuditChainReport[]> {
  const dir = opts.dir ?? auditDir();
  if (!existsSync(dir)) return [];
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl")).sort();
  } catch {
    return [];
  }
  const reports: AuditChainReport[] = [];
  for (const f of files) {
    const report: AuditChainReport = { file: f, lines: 0, verified: 0, legacy: 0, torn: 0, ok: true };
    let text: string;
    try {
      text = await readFile(join(dir, f), "utf-8");
    } catch {
      continue;
    }
    let expectSeq = 0;
    let chain = "genesis";
    const linesArr = text.split("\n");
    for (let i = 0; i < linesArr.length; i++) {
      const line = linesArr[i]!;
      if (!line.trim()) continue;
      report.lines++;
      let rec: AuditRecord;
      try {
        rec = JSON.parse(line) as AuditRecord;
      } catch {
        report.torn++;
        continue;
      }
      if (typeof rec.seq !== "number" || typeof rec.chain !== "string") {
        report.legacy++;
        continue;
      }
      const expect = hashRecord(chain, { ...rec, chain: undefined } as AuditRecord);
      if (rec.seq !== expectSeq + 1) {
        if (!report.firstBreak) report.firstBreak = { line: i + 1, reason: `seq ${rec.seq} follows ${expectSeq}` };
        report.ok = false;
      } else if (rec.chain !== expect) {
        if (!report.firstBreak) report.firstBreak = { line: i + 1, reason: "hash mismatch — record edited, reordered, or inserted" };
        report.ok = false;
      } else {
        report.verified++;
      }
      expectSeq = rec.seq;
      chain = rec.chain;
    }
    reports.push(report);
  }
  return reports;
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

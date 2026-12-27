// The audit file format: the JSONL record schema, the file paths, and the
// tamper-evident keyed hash chain. Writer (auditLogger) appends through
// chainedAppend; verifier (auditVerify) recomputes with hashRecord — both
// sides share exactly one definition of what a valid chain is.
//
// Threat bounds, honestly: the chain detects corruption, crash tearing, and
// rewrites performed without the key. Keyed records are HMAC-SHA256 under a
// user-level key stored outside the audit directory, so tampering requires
// more than recomputing a public hash — but a local attacker who reads the
// key can still forge. The scheme marker in each chain value (`h1:`) makes
// downgrading a keyed tail back to the unkeyed scheme a verification break.
// Non-repudiable evidence requires an external append-only sink; this chain
// is the local integrity floor, not the ceiling.

import { createHash, createHmac, randomBytes } from "node:crypto";
import { appendFile, readFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { writeSensitiveFile } from "@codepilot/platform/sensitiveWrite.js";
import { join } from "node:path";
import { homedir } from "node:os";
import type { HookEventName, HookExecutionOutcome, HookProvenance } from "@codepilot/contracts/hooks.js";
import type { ToolErrorInfo, ToolInvocationInfo } from "@codepilot/contracts/blocks.js";
import type { ProviderFailureKind } from "@codepilot/contracts/provider.js";
import type { PreflightPolicyMatrixStep } from "@codepilot/contracts/permissions.js";
import type { CompactionDiagnosticEvent } from "@codepilot/contracts/events.js";

export interface AuditRecord {
  /** ISO-8601 timestamp. */
  ts: string;
  sessionId: string;
  type:
    | "tool_call"
    | "tool_result"
    | "tool_invocation"
    | "permission_decision"
    | "hook_execution"
    | "hook_rewrite"
    | "request"
    | "system_notice"
    | "content_replacement"
    | "error"
    | "compaction"
    | "compaction_diagnostic"
    | "net_proxy";
  /** Tool name for tool_call / tool_result records. */
  tool?: string | undefined;
  /** Short, redaction-safe summary of the primary argument. */
  input?: string | undefined;
  /** Opaque id correlating a tool_call with its tool_result. */
  toolCallId?: string | undefined;
  /** hook_rewrite rows: what was rewritten, by which hook, sizes only —
   * content stays in the session JSONL so this pipeline stays input-free. */
  rewriteTarget?: "input" | "result" | undefined;
  rewriteHook?: string | undefined;
  rewriteTruncated?: boolean | undefined;
  rewriteBeforeChars?: number | undefined;
  rewriteAfterChars?: number | undefined;
  /** True when the tool returned / threw an error. */
  isError?: boolean | undefined;
  /** Length of the (already-redacted) result text. */
  resultChars?: number | undefined;
  /** Free-form message for error records. */
  message?: string | undefined;
  /** Canonical tool origin for tool lifecycle records. */
  invocation?: ToolInvocationInfo | undefined;
  /** Structured tool failure metadata when the result carries it. */
  toolError?: ToolErrorInfo | undefined;
  /** Provider request metadata for `request` records. These records contain
   * telemetry only — never prompt or completion content. */
  provider?: string | undefined;
  model?: string | undefined;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cacheReadTokens?: number | undefined;
  cacheWriteTokens?: number | undefined;
  ttftMs?: number | undefined;
  ok?: boolean | undefined;
  failureKind?: ProviderFailureKind | undefined;
  /** Durable system-notice delivery evidence; ids only, never notice text. */
  systemNoticeIds?: string[] | undefined;
  noticeId?: string | undefined;
  noticeKind?: string | undefined;
  /** Nested invocation correlation fields for tool lifecycle records. */
  invocationId?: string | undefined;
  parentToolCallId?: string | undefined;
  /** Per-file monotonic sequence and rolling tamper-evidence hash, assigned at
   * append time. Absent on records written before chaining existed — those
   * form an unverifiable legacy prefix that verification reports but tolerates. */
  seq?: number | undefined;
  chain?: string | undefined;
  /** Sub-agent correlation for a relayed tool row; ids only, never objective/input. */
  subagentSessionId?: string | undefined;
  subagentParentSessionId?: string | undefined;
  subagentParentToolCallId?: string | undefined;
  /** Permission adjudication metadata for `permission_decision` records. */
  decision?: "allow" | "deny" | undefined;
  decisionSource?: string | undefined;
  decisionScope?: string | undefined;
  reason?: string | undefined;
  cause?: unknown | undefined;
  matrixStep?: PreflightPolicyMatrixStep | undefined;
  policyVersion?: number | undefined;
  inputHash?: string | undefined;
  phase?: "started" | "finished" | undefined;
  durationMs?: number | undefined;
  /** Compaction decision/failure metadata for `compaction_diagnostic` records.
   * Counts and classifications only — transcript content stays in the session
   * log and is never copied here. */
  trigger?: CompactionDiagnosticEvent["trigger"] | undefined;
  compactionPhase?: CompactionDiagnosticEvent["phase"] | undefined;
  implementation?: CompactionDiagnosticEvent["implementation"] | undefined;
  tokensBefore?: number | undefined;
  tokensAfter?: number | undefined;
  cachePreserved?: boolean | undefined;
  fallbackLevel?: CompactionDiagnosticEvent["fallbackLevel"] | undefined;
  summaryFailure?: CompactionDiagnosticEvent["summaryFailure"] | undefined;
  compactionRungs?: CompactionDiagnosticEvent["rungs"] | undefined;
  /** Artifact offload metadata for `content_replacement` records. */
  ownerId?: string | undefined;
  target?: "tool_result" | "image" | "tool_call_input" | undefined;
  artifactRef?: string | undefined;
  bytes?: number | undefined;
  /** Hook execution metadata for `hook_execution` records. */
  hookEvent?: HookEventName | undefined;
  handlerType?: "command" | "http" | "mcp_tool" | "prompt" | "agent" | "unknown" | undefined;
  outcome?: HookExecutionOutcome | undefined;
  exitCode?: number | null | undefined;
  subjectHash?: string | undefined;
  provenance?: HookProvenance | undefined;
  /** Egress-proxy control evidence for `net_proxy` records. Host/counters
   * only — never secret values, command strings, or request content. */
  netProxyKind?: "refusal" | "tunnel" | "secret_failure" | undefined;
  host?: string | undefined;
  port?: number | undefined;
  header?: string | undefined;
  secretSource?: "env" | "command" | undefined;
  attempts?: number | undefined;
  failures?: number | undefined;
}

/** Where the audit log lives. */
export function auditDir(): string {
  return join(homedir(), ".codepilot", "audit");
}

export function auditFileFor(date = new Date()): string {
  const day = date.toISOString().slice(0, 10); // YYYY-MM-DD
  return join(auditDir(), `${day}.jsonl`);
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

export function hashRecord(chain: string, rec: AuditRecord): string {
  return createHash("sha256")
    .update(`${chain}\n${stableStringify(rec)}`)
    .digest("hex");
}

/** User-level key for the keyed chain generation — outside the audit
 * directory so a rewrite of the audit tree alone cannot forge continuity.
 * Created on first use; owner-only permissions. */
function auditChainKeyPath(): string {
  return join(homedir(), ".codepilot", "audit-chain.key");
}

let cachedKey: string | null = null;

export async function loadAuditChainKey(): Promise<string> {
  if (cachedKey) return cachedKey;
  const path = auditChainKeyPath();
  if (existsSync(path)) {
    cachedKey = (await readFile(path, "utf-8")).trim();
    if (cachedKey.length >= 32) return cachedKey;
    throw new Error("audit chain key file is corrupt");
  }
  const key = randomBytes(32).toString("hex");
  await mkdir(join(homedir(), ".codepilot"), { recursive: true });
  await writeSensitiveFile(path, key);
  cachedKey = key;
  return key;
}

const KEYED_CHAIN_PREFIX = "h1:";

/** Whether a chain value belongs to the keyed generation. */
export function isKeyedChain(chain: string): boolean {
  return chain.startsWith(KEYED_CHAIN_PREFIX);
}

/** Keyed rolling hash — self-describing scheme: the `h1:` prefix on the chain
 * value tells the verifier which construction this record was written with,
 * and forbids silent downgrade once a file has gone keyed. */
export function hashRecordKeyed(chain: string, rec: AuditRecord, key: string): string {
  return (
    KEYED_CHAIN_PREFIX +
    createHmac("sha256", key)
      .update(`${chain}\n${stableStringify(rec)}`)
      .digest("hex")
  );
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
export function chainedAppend(file: string, rec: AuditRecord): Promise<void> {
  const s = chainStateFor(file);
  const task = s.queue.then(async () => {
    if (!s.loaded) await recoverChain(file, s);
    rec.seq = s.seq + 1;
    rec.chain = hashRecordKeyed(s.chain, rec, await loadAuditChainKey());
    await appendFile(file, `${JSON.stringify(rec)}\n`, "utf-8");
    s.seq = rec.seq;
    s.chain = rec.chain;
  });
  s.queue = task.catch(() => undefined);
  return task;
}

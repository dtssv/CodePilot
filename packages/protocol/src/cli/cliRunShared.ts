/**
 * Shared rendering and flag-resolution helpers for the headless CLI commands.
 * Split from cli/run.ts.
 */

import { existsSync, readFileSync } from "node:fs";
import { parseOutputFormat, type Event, type OutputFormat, type PermissionMode } from "@codepilot/core";
import type { StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import { PrettyRenderer, prettyOutput } from "../cliRender.js";

interface RunFlags {
  model?: string | undefined;
  provider?: string | undefined;
  cwd?: string | undefined;
  permissionMode: PermissionMode;
  /** Machine-readable output format; undefined means human text to stderr. */
  format?: OutputFormat | undefined;
  /** Cap on agent turns for this run (maps to config.maxTurns). */
  maxTurns?: number | undefined;
  quiet: boolean;
  yolo: boolean;
  resume?: string | undefined;
  responseFormat?: StreamChatOptions["responseFormat"] | undefined;
}

export function resolveRunFlags(flags: Record<string, string | boolean>): RunFlags {
  const mode = (flags["permission-mode"] as PermissionMode | undefined) ?? null;
  const yolo = flags.yolo === true || mode === "yolo";
  // Output format: explicit `--output-format text|json|stream-json`, or the
  // legacy boolean `--json` alias (a raw event NDJSON stream historically) which
  // now maps to `stream-json` — the same per-event NDJSON plus a closing result.
  let format: OutputFormat | undefined;
  const rawFormat = flags["output-format"];
  if (typeof rawFormat === "string") {
    format = parseOutputFormat(rawFormat);
  } else if (flags.json === true) {
    format = "stream-json";
  }
  const rawMaxTurns = flags["max-turns"];
  const maxTurns = typeof rawMaxTurns === "string" ? Number(rawMaxTurns) : undefined;
  const resumeRaw = flags.resume ?? flags.session;
  const resume = typeof resumeRaw === "string" && resumeRaw.trim() !== "" ? resumeRaw.trim() : undefined;
  const schemaRaw = flags["output-schema"];
  return {
    model: flags.model as string | undefined,
    provider: flags.provider as string | undefined,
    cwd: flags.cwd as string | undefined,
    permissionMode: yolo ? "yolo" : (mode ?? pickDefaultMode()),
    format,
    maxTurns: Number.isFinite(maxTurns) && (maxTurns as number) >= 0 ? maxTurns : undefined,
    quiet: flags.quiet === true,
    yolo,
    ...(resume ? { resume } : {}),
    ...(typeof schemaRaw === "string" ? { responseFormat: parseOutputSchema(schemaRaw) } : {}),
  };
}

/** `--output-schema` is a JSON Schema object, a `{name,schema}` envelope, or a
 * path to either. Invalid input throws so the CLI can exit 2. */
export function parseOutputSchema(raw: string): NonNullable<StreamChatOptions["responseFormat"]> {
  const text = raw.trim();
  const source = text.startsWith("{") ? text : existsSync(text) ? readFileSync(text, "utf8") : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error(`--output-schema must be JSON or a JSON file (got: ${raw})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--output-schema must be a JSON object");
  }
  const rec = parsed as Record<string, unknown>;
  if (rec.schema && typeof rec.schema === "object" && rec.schema !== null && !Array.isArray(rec.schema)) {
    return {
      name: typeof rec.name === "string" && rec.name.trim() !== "" ? rec.name : "output",
      schema: rec.schema as Record<string, unknown>,
      ...(typeof rec.strict === "boolean" ? { strict: rec.strict } : {}),
    };
  }
  return { name: "output", schema: rec };
}

function pickDefaultMode(): PermissionMode {
  // Non-TTY (pipe / CI / scripted) defaults to auto-edit so single-shot use
  // doesn't deadlock on a permission prompt the user can't see.
  if (!process.stdin.isTTY) return "auto-edit";
  return "ask";
}

export function resolveGoalFlags(flags: Record<string, string | boolean>): RunFlags & {
  maxRounds?: number | undefined;
  maxStalls?: number | undefined;
} {
  const base = resolveRunFlags(flags);
  const max = flags["max-rounds"];
  const maxRounds = typeof max === "string" ? Number(max) : undefined;
  const stalls = flags["max-stalls"];
  const maxStalls = typeof stalls === "string" ? Number(stalls) : undefined;
  return {
    ...base,
    maxRounds: Number.isFinite(maxRounds) ? maxRounds : undefined,
    maxStalls: Number.isFinite(maxStalls) ? maxStalls : undefined,
  };
}

const prettyRenderers = new WeakMap<NodeJS.WriteStream, PrettyRenderer>();

/** Renders an event to stderr: styled on a terminal, plain text otherwise. */
export function renderEventText(e: Event, stream: NodeJS.WriteStream, skipMessageText = false): void {
  if (prettyOutput(stream)) {
    let r = prettyRenderers.get(stream);
    if (!r) prettyRenderers.set(stream, (r = new PrettyRenderer(stream)));
    r.render(e);
    return;
  }
  switch (e.type) {
    case "message_delta":
      if (e.delta.type === "text") {
        stream.write(e.delta.text);
      }
      return;
    case "message":
      if (e.role === "assistant" && !skipMessageText) {
        for (const b of e.content) {
          if (b.type === "text") stream.write(b.text);
        }
      }
      return;
    case "tool_call":
      stream.write(`\n[tool:${e.name}] ${safeJson(e.input)}\n`);
      return;
    case "tool_result":
      stream.write(`[result${e.isError ? " error" : ""}] ${truncate(e.content, 400)}\n`);
      return;
    case "status":
      stream.write(`\n[status:${e.status}]\n`);
      return;
    case "plan":
      stream.write(`\n[plan] ${e.steps.map((s) => `${s.id}:${s.status}`).join(", ")}\n`);
      return;
    case "usage":
      stream.write(`[usage] in=${e.usage.input} out=${e.usage.output}${e.usage.costUSD !== undefined ? ` cost=$${e.usage.costUSD.toFixed(4)}` : ""}\n`);
      return;
    case "compaction":
      stream.write(`[${e.kind === "micro-fold" ? "archived" : "compaction"}] ${truncate(e.summary, 200)}\n`);
      return;
    case "error":
      stream.write(`\n[error${e.recoverable ? " recoverable" : ""}] ${e.message}\n`);
      return;
    case "retry":
      stream.write(`\n[retry ${e.attempt}/${e.maxAttempts}] ${truncate(e.reason, 160)} — retrying in ${Math.round(e.delayMs / 1000)}s\n`);
      return;
    case "team_message":
      stream.write(`[team:${e.kind ?? "msg"}] ${e.from} → ${e.to}: ${truncate(e.content, 300)}\n`);
      return;
  }
}

export function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

export function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/**
 * Tracks the last assistant message text. Used to print the final answer on
 * success and as the basis for `--json` consumers that only want the result.
 */
export class AssistantBuffer {
  private current: string = "";
  private lastFinal = "";
  reset(): void {
    this.current = "";
  }
  push(text: string): void {
    this.current += text;
  }
  sealFinal(): void {
    if (this.current.length > 0) {
      this.lastFinal = this.current;
      this.current = "";
    }
  }
  snapshot(): string {
    return this.current.length > 0 ? this.current : this.lastFinal;
  }
}

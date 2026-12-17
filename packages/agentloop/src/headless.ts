/**
 * Shared headless (non-interactive / print-mode) output contract. One prompt
 * runs to completion via a sink as `text`, `json`, or `stream-json` (the latter
 * two share `HeadlessResult`). Never prompts interactively. @module headless
 */
import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import { classifyRunExitCode, extractExitFrames } from "@codepilot/contracts/exitCodes.js";

/** The minimal session surface headless mode needs. The concrete `Session`
 * class (and any test fake) is structurally compatible; kept narrow so this
 * module stays free of a session import cycle. */
export interface HeadlessSession {
  readonly id: string;
  subscribe(listener: (ev: Event) => void): () => void;
  turns: { prompt(text: string): Promise<unknown> };
  introspection: { filterToolRegistry(allowed: string[]): void; getUsage(): UsageInfo };
}

export type OutputFormat = "text" | "json" | "stream-json";

/** The single JSON object emitted by `json` (and closing `stream-json`). */
export interface HeadlessResult {
  type: "result";
  subtype: "success" | "error";
  /** The final assistant text (or an error message when subtype is error). */
  result: string;
  /** Session id (so callers can resume later). */
  session_id: string;
  /** Aggregated token usage for the run. */
  usage: UsageInfo;
  /** Approximate USD cost, when computable. */
  cost_usd?: number;
  /** Wall-clock duration of the run, in ms. */
  duration_ms: number;
  /** Number of assistant turns (messages) produced. */
  num_turns: number;
  /** Whether the model called any tools during the run. */
  had_tool_calls: boolean;
  /** Any errors emitted by the agent loop. */
  errors: string[];
  /** CLI exit-code-table classification of this run (contracts/exitCodes).
   * Additive wire field: older consumers ignore it, new ones can propagate
   * the exact terminal semantics instead of re-deriving them. */
  exit_code: number;
}

export interface HeadlessOptions {
  session: HeadlessSession;
  prompt: string;
  format: OutputFormat;
  /** Restrict which tools the agent can use. Turn limits are config-driven
   * (`config.maxTurns`, applied at session creation), so there is no maxTurns
   * option here. */
  allowedTools?: string[];
  /** Sink for every output line (a trailing newline is appended per line).
   * Defaults to `process.stdout.write`. Injected in tests and reused by every
   * entry point so the contract is identical across surfaces. */
  write?: (line: string) => void;
}

/**
 * Run a single prompt in headless mode and write output via the sink. Resolves
 * on completion/error; caller disposes the session. Returns `HeadlessResult`.
 */
export async function runHeadless(opts: HeadlessOptions): Promise<HeadlessResult> {
  const { session, prompt, format, allowedTools } = opts;
  const emit = opts.write ?? ((line: string) => void process.stdout.write(line));
  const writeNdjson = (value: unknown): void => emit(JSON.stringify(value) + "\n");
  const startedAt = Date.now();

  // Apply tool restriction before prompting: filter the session's tool
  // registry so the model only sees the allowed tools.
  if (allowedTools && allowedTools.length > 0) {
    session.introspection.filterToolRegistry(allowedTools);
  }

  const events: Event[] = [];
  let hadToolCalls = false;
  const errors: string[] = [];
  let lastError: string | null = null;

  const unsubscribe = session.subscribe((ev: Event) => {
    events.push(ev);
    if (format === "stream-json") {
      // Emit each event as a single NDJSON line immediately.
      writeNdjson(ev);
    }
    if (ev.type === "tool_call") hadToolCalls = true;
    if (ev.type === "error") errors.push(ev.message);
  });

  try {
    await session.turns.prompt(prompt);
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    errors.push(lastError);
  } finally {
    unsubscribe();
  }

  const duration_ms = Date.now() - startedAt;
  const finalText = extractFinalAssistantText(events);
  const usage = session.introspection.getUsage();
  const num_turns = countAssistantTurns(events);
  // Provider death does not throw: the loop treats it as recoverable error
  // events and the run "completes" with nothing produced. Defining success as
  // "prompt did not throw" alone reports that catastrophe as subtype:success
  // with an empty result — and because the CLI maps subtype to the exit code,
  // CI chaining on exit 0 would deploy on a dead provider. A run that produced
  // no assistant text while error events explain why is a failed run. Mid-run
  // recoverable errors with real output still count as success, per the
  // documented errors-field contract.
  const producedNothing = finalText.trim() === "" && errors.length > 0;
  const success = lastError === null && !producedNothing;

  const exitCode = classifyRunExitCode(
    extractExitFrames(events, { failed: !success }),
  );

  const result: HeadlessResult = {
    type: "result",
    subtype: success ? "success" : "error",
    result: success ? finalText : (lastError ?? finalText),
    session_id: session.id,
    usage,
    cost_usd: usage.costUSD,
    duration_ms,
    num_turns,
    had_tool_calls: hadToolCalls,
    errors,
    exit_code: exitCode,
  };

  if (format === "text") {
    emit(result.result + "\n");
    return result;
  }
  // json: one result object. stream-json: events already streamed, close with
  // the same result object so consumers know the run is done.
  writeNdjson(result);
  return result;
}

/** Extract the text of the last assistant message from the event stream. */
export function extractFinalAssistantText(events: readonly Event[]): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "message" && e.role === "assistant") {
      const text = e.content
        .filter((b) => b.type === "text")
        .map((b) => (b as { text: string }).text)
        .join("")
        .trim();
      if (text.length > 0) return text;
    }
  }
  return "";
}

/** Count distinct assistant message events (turns). */
export function countAssistantTurns(events: readonly Event[]): number {
  let n = 0;
  for (const e of events) {
    if (e.type === "message" && e.role === "assistant") n++;
  }
  return n;
}

/** Validate an output-format argument. Returns the normalised value or throws
 * with a helpful message. `undefined` and "text" both yield "text". */
export function parseOutputFormat(raw: string | undefined): OutputFormat {
  if (raw === undefined || raw === "text") return "text";
  if (raw === "json" || raw === "stream-json") return raw;
  throw new Error(`--output-format must be one of: text, json, stream-json (got: ${raw})`);
}

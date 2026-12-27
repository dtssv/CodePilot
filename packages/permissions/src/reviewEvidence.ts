// Shadow-transcript evidence for the auto-permission reviewer: a bounded,
// self-contained snapshot of the recent session transcript, serialized for
// the classifier's prompt. Three invariants, translated from the reference
// design's shadow transcript:
//
// 1. Pair completeness — a tool_result never appears without its tool_call.
//    Output without the action that produced it is not evidence, so the two
//    are grouped into one atomic unit before truncation can separate them
//    (the same constraint compaction's snapCutoffToToolPairs enforces for
//    provider-message validity, here for interpretability).
// 2. Input budget — the snapshot has an explicit token budget with tail
//    priority: the newest units are the most decision-relevant, so overflow
//    drops the oldest whole units rather than truncating mid-context.
// 3. Freeze — the snapshot is plain immutable data. The caller builds it once
//    per adjudication and retries of the same adjudication reuse the same
//    capture even as the live transcript keeps moving.

import type { Event } from "@codepilot/contracts/events.js";

export interface TranscriptEvidenceSnapshot {
  /** Serialized evidence, oldest first, untrusted transcript content. */
  text: string;
  /** Evidence-bearing events included in the snapshot. */
  eventCount: number;
  /** Estimated token cost of `text` (chars/4 heuristic). */
  tokens: number;
  /** Older evidence units existed but did not fit the window/budget. */
  truncated: boolean;
}

/** One atomic evidence unit: a message, or a tool call with its result when
 * the pair is complete. Atomicity is what makes tail-truncation pair-safe. */
type EvidenceUnit =
  | { kind: "message"; role: string; text: string }
  | {
      kind: "tool";
      name: string;
      inputLine?: string | undefined;
      outcome?: "ok" | "error" | undefined;
      outputLine?: string | undefined;
      unpaired?: boolean | undefined;
    };

const DEFAULT_MAX_EVENTS = 20;
const DEFAULT_TOKEN_BUDGET = 6_000;
/** Per-field serialization caps: evidence lines stay evidence, not dumps. */
const INPUT_LINE_CAP = 240;
const OUTPUT_LINE_CAP = 500;
const MESSAGE_LINE_CAP = 500;

/** chars/4 — the codebase-standard heuristic when no tokenizer is at hand;
 * the budget is approximate by design, exactness buys nothing here. */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function oneLine(text: string, cap: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > cap ? `${flat.slice(0, cap - 3)}...` : flat;
}

/** Short best-effort primary argument for a tool input: the command, path or
 * query. Display evidence only, never a policy input. */
function inputLineOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const o = input as Record<string, unknown>;
  const v = o.command ?? o.cmd ?? o.path ?? o.file_path ?? o.url ?? o.query ?? o.pattern;
  if (typeof v === "string" && v) return oneLine(v, INPUT_LINE_CAP);
  try {
    return oneLine(JSON.stringify(input), INPUT_LINE_CAP);
  } catch {
    return undefined;
  }
}

function outputLineOf(output: unknown): string | undefined {
  if (typeof output === "string") return output.trim() ? oneLine(output, OUTPUT_LINE_CAP) : undefined;
  if (output === undefined || output === null) return undefined;
  try {
    return oneLine(JSON.stringify(output), OUTPUT_LINE_CAP);
  } catch {
    return undefined;
  }
}

function textOfMessage(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((b) =>
      b && typeof b === "object" && (b as { type?: string | undefined }).type === "text" ? [(b as { text?: string | undefined }).text ?? ""] : [],
    )
    .join("\n")
    .trim();
}

/**
 * Group the transcript tail into atomic evidence units, newest first.
 * Evidence-bearing events are user/assistant text messages and
 * tool_call/tool_result pairs; control events (statuses, notices, audits)
 * carry no proportionality signal and are skipped. Scanning backward pairs
 * each result with the nearest preceding unmatched call — a result whose
 * call lies outside the scanned range stays an unpaired singleton rather
 * than pulling unbounded history into the window.
 */
function collectUnits(events: readonly Event[]): EvidenceUnit[] {
  const units: EvidenceUnit[] = [];
  // Scanning backward meets every result before its call: toolCallId → index
  // into `units` of the result-bearing unit still waiting for its call.
  const waitingResults = new Map<string, number>();
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "tool_result") {
      const outcome = e.isError ? ("error" as const) : ("ok" as const);
      const outputLine = outputLineOf(e.content);
      // Position the unit where the result happened; a later-encountered call
      // merges into it, so the pair keeps the result's transcript position.
      units.push({
        kind: "tool",
        name: e.name,
        outcome,
        ...(outputLine ? { outputLine } : {}),
        unpaired: true,
      });
      waitingResults.set(e.toolCallId, units.length - 1);
    } else if (e.type === "tool_call") {
      const inputLine = inputLineOf(e.input);
      const waitingIdx = waitingResults.get(e.id);
      if (waitingIdx !== undefined) {
        // Complete the pair in place: the unit already carries the outcome.
        const unit = units[waitingIdx]!;
        if (unit.kind === "tool") {
          unit.name = e.name;
          if (inputLine) unit.inputLine = inputLine;
          unit.unpaired = undefined;
          waitingResults.delete(e.id);
        }
      } else {
        units.push({
          kind: "tool",
          name: e.name,
          ...(inputLine ? { inputLine } : {}),
        });
      }
    } else if (e.type === "message" && (e.role === "user" || e.role === "assistant")) {
      const text = textOfMessage(e.content);
      if (text)
        units.push({
          kind: "message",
          role: e.role,
          text: oneLine(text, MESSAGE_LINE_CAP),
        });
    }
  }
  return units;
}

function renderUnit(unit: EvidenceUnit): string {
  if (unit.kind === "message") return `${unit.role}: ${unit.text}`;
  const head = unit.unpaired ? `tool_result ${unit.name}` : `tool ${unit.name}${unit.inputLine ? `(${unit.inputLine})` : ""}`;
  if (unit.outcome === undefined) return `${head} → (no result yet)`;
  const tail = unit.outputLine ? `: ${unit.outputLine}` : "";
  return `${head} → ${unit.outcome}${tail}`;
}

/**
 * Build the bounded shadow-transcript snapshot for one adjudication. Returns
 * undefined when the transcript carries no evidence at all — the caller then
 * falls back to summary-only evidence rather than shipping an empty section.
 */
export function buildTranscriptEvidence(
  events: readonly Event[],
  opts?: { maxEvents?: number | undefined; tokenBudget?: number | undefined },
): TranscriptEvidenceSnapshot | undefined {
  const maxEvents = opts?.maxEvents ?? DEFAULT_MAX_EVENTS;
  const tokenBudget = opts?.tokenBudget ?? DEFAULT_TOKEN_BUDGET;
  if (events.length === 0) return undefined;

  const newestFirst = collectUnits(events);
  if (newestFirst.length === 0) return undefined;

  // Tail priority: accumulate from the newest unit backward, stopping at the
  // event cap or the token budget — whichever bites first. Units are atomic,
  // so either cutoff is pair-complete by construction.
  const kept: EvidenceUnit[] = [];
  let eventCount = 0;
  let tokens = 0;
  for (const unit of newestFirst) {
    const line = renderUnit(unit);
    const cost = estimateTokens(line) + 1;
    // A tool unit is one logical interaction but up to two transcript events;
    // counting units as one or two is noise at this budget granularity, so
    // count events as units — the cap is a recency guarantee, not accounting.
    if (eventCount > 0 && (eventCount >= maxEvents || tokens + cost > tokenBudget)) break;
    if (tokens + cost > tokenBudget && eventCount === 0) {
      // Even the newest unit alone busts the budget: keep it anyway — the most
      // recent action is the single most decision-relevant piece of evidence,
      // and its per-field caps already bound the blast radius.
      kept.push(unit);
      eventCount += 1;
      tokens += cost;
      break;
    }
    kept.push(unit);
    eventCount += 1;
    tokens += cost;
  }

  const truncated = kept.length < newestFirst.length;
  const text = kept.reverse().map(renderUnit).join("\n");
  return { text, eventCount, tokens, truncated };
}

// Summarisation, transcript views, and hard-trim compaction pipeline.

import { projectContextEdits } from "../agent/agent-messages.js";
import type { ChatProvider } from "../providers/types.js";
import {
  type Event,
  normalizePlanStepStatus,
  type PlanStep,
} from "../types.js";
import { extractFileLedger, type FileLedger, formatFileLedger, mergeFileLedgers } from "./fileLedger.js";
import {
  type CompactionResult,
  defaultKeepRecentTokens,
  findCutoff,
  foldToolResults,
  MIN_KEEP_RECENT_MESSAGES,
} from "./fold.js";
import type { CompactionOptions } from "./geometry.js";
import {
  estimateEventTokens,
  FORCED_SHRINK_RATIO,
  shouldCompact,
} from "./geometry.js";
import { applyToolResultPruneOverlays } from "./prune.js";
import { estimateTokens as defaultTokenEstimator, estimateMessagesTokens } from "./tokens.js";
import { truncateToolCallInput } from "./toolInput.js";


/** Internal helper used by session — extract the most recent plan. */
export function extractPlan(events: readonly Event[]): PlanStep[] | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "plan") {
      // Coerce legacy `blocked` (and any unknown) so resumed JSONL stays valid.
      return e.steps.map((s) => ({
        ...s,
        status: normalizePlanStepStatus(s.status as string),
      }));
    }
  }
  return undefined;
}


export function buildLocalHandoffSummary(
  dropped: Event[],
  maxChars: number = HANDOFF_MAX_CHARS,
): string {
  const userAsks: string[] = [];
  const errors: string[] = [];
  const decisions: string[] = [];
  const askCap = Math.min(500, Math.max(120, Math.floor(maxChars / 6)));
  const ledger = extractFileLedger(dropped);

  for (const e of dropped) {
    if (e.type === "message" && e.role === "user") {
      const text = e.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("\n")
        .trim();
      if (
        text &&
        !text.startsWith("[Earlier conversation summary]") &&
        !text.startsWith("HANDOFF") &&
        !text.startsWith("## Goals") &&
        !text.startsWith("## Concepts")
      ) {
        userAsks.push(text.length > askCap ? `${text.slice(0, askCap)}…` : text);
      }
    }
    if (e.type === "message" && e.role === "assistant") {
      const text = e.content
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("\n")
        .trim();
      if (text && text.length < 400 && /(?:^|\n)(?:I(?:'ll| will)|Next|Going to|Plan:)/i.test(text)) {
        decisions.push(text.length > 240 ? `${text.slice(0, 240)}…` : text);
      }
    }
    if (e.type === "tool_call") {
      const inp = e.input as Record<string, unknown> | undefined;
      const command = inp?.command;
      if (typeof command === "string" && /(?:npm|pnpm|yarn|pytest|cargo|go test|make)\b/i.test(command)) {
        decisions.push(`ran: ${command.length > 160 ? `${command.slice(0, 160)}…` : command}`);
      }
    }
    if (e.type === "tool_result" && e.isError) {
      const head = e.content.slice(0, 220).replace(/\s+/g, " ");
      errors.push(`${e.name}: ${head}`);
    }
  }

  const plan = extractPlan(dropped);
  // Preserve the initial user goal plus the most recent asks so early
  // constraints do not roll off in long sessions.
  const keptAsks =
    userAsks.length <= 5
      ? userAsks
      : [userAsks[0]!, ...userAsks.slice(-4)];
  const objective =
    keptAsks.length > 0
      ? keptAsks.map((u) => `- ${u}`).join("\n")
      : "- (none)";
  const details: string[] = [];
  for (const d of decisions.slice(-8)) details.push(`- ${d}`);
  if (details.length === 0) details.push("- (none)");

  const fmtStep = (s: { status: string; id: string; title: string }) =>
    `- [${s.status}] ${s.id} — ${s.title}`;
  const completed =
    plan && plan.length > 0
      ? plan.filter((s) => s.status === "completed").map(fmtStep)
      : [];
  const inProgress =
    plan && plan.length > 0
      ? plan.filter((s) => s.status === "in_progress").map(fmtStep)
      : [];
  const pending =
    plan && plan.length > 0
      ? plan.filter((s) => s.status === "pending").map(fmtStep)
      : [];
  const errorLines = errors.slice(-6).map((err) => `- ${err}`);
  const nextPlan =
    plan?.find((s) => s.status === "in_progress") ??
    plan?.find((s) => s.status === "pending");

  const sections = [
    "## Goals",
    objective,
    "",
    "## Concepts",
    "- (none)",
    "",
    "## Key files",
    ...(ledger.modified.length > 0 || ledger.read.length > 0
      ? [
          ...ledger.modified.slice(-15).map((p) => `- \`${p}\` — modified`),
          ...ledger.read.slice(-15).map((p) => `- \`${p}\` — read`),
        ]
      : ["- (none)"]),
    "",
    "## Errors",
    ...(errorLines.length > 0 ? errorLines : ["- (none)"]),
    "",
    "## Done",
    ...(completed.length > 0 ? completed : ["- (none)"]),
    "",
    "## Pending",
    ...(pending.length > 0 ? pending : ["- (none)"]),
    "",
    "## Current",
    ...(inProgress.length > 0 ? inProgress : ["- (none)"]),
    "",
    "## Up next",
    nextPlan
      ? `1. Continue plan step \`${nextPlan.id}\` — ${nextPlan.title}.`
      : "1. Continue from the recent turns below; re-read files if exact text is needed.",
    "2. (none)",
    "",
    "## Critical",
    ...(details[0] === "- (none)" ? ["- (none)"] : details),
  ];
  const body = sections.join("\n");
  const tags = formatFileLedger({
    read: ledger.read.slice(-40),
    modified: ledger.modified.slice(-80),
  });
  return capText(tags ? `${tags}\n\n${body}` : body, maxChars);
}

/**
 * Shrink oversized payloads until under budget. Prefer tool dumps; never
 * truncate the latest user message or plan events.
 */
function truncateOversizedPayloads(
  events: Event[],
  budget: number,
  est: (s: string) => number,
): { events: Event[]; changed: boolean } {
  const working = events.slice();
  let changed = false;
  let guard = 0;
  const lastUser = findLastUserMessageIndex(working);

  while (estimateEventTokens(working, est) > budget && guard++ < 48) {
    let bestIdx = -1;
    let bestScore = -1;
    for (let i = 0; i < working.length; i++) {
      const e = working[i]!;
      const len = payloadLen(e);
      if (len < 80) continue;
      const pri = truncationPriority(e, i, lastUser);
      if (pri < 0) continue;
      const score = pri * 1_000_000 + len;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    const e = working[bestIdx]!;
    const len = payloadLen(e);
    // Shrink aggressively when far over budget; floor at 80 so dumps can
    // keep collapsing across iterations.
    const keepChars = Math.max(80, Math.floor(len / 2));
    if (e.type === "tool_result") {
      // Fold stubs are already non-semantic dumps — collapse to a one-liner.
      if (e.content.startsWith("[folded tool_result")) {
        working[bestIdx] = {
          ...e,
          content: e.artifactRef
            ? `[folded ${e.name} — already seen; read_artifact ${e.artifactRef} if needed]`
            : `[folded ${e.name} — already seen; do not re-call]`,
        };
        changed = true;
        continue;
      }
      const refHint = e.artifactRef
        ? ` Full text: read_artifact ${e.artifactRef}.`
        : " Re-run only if you still need the omitted bytes.";
      const notice = `\n… [truncated to fit context window.]${refHint}\n`;
      const bodyBudget = Math.max(40, keepChars - notice.length);
      const head = Math.floor(bodyBudget * 0.7);
      const tail = Math.max(0, bodyBudget - head);
      working[bestIdx] = {
        ...e,
        content:
          e.content.slice(0, head) +
          notice +
          (tail > 0 ? e.content.slice(-tail) : ""),
      };
      changed = true;
    } else if (e.type === "message" && e.role === "assistant") {
      working[bestIdx] = {
        ...e,
        content: e.content.map((b) =>
          b.type === "text" && b.text.length > keepChars
            ? {
                ...b,
                text:
                  b.text.slice(0, keepChars) +
                  `\n… [assistant text truncated to fit context window]`,
              }
            : b,
        ),
      };
      changed = true;
    } else if (e.type === "compaction" && e.summary.length > 200) {
      // Keep the head (Goals / Pending / Current / files) — drop the tail first.
      working[bestIdx] = {
        ...e,
        summary:
          capText(e.summary, keepChars).replace(/…$/, "") +
          "\n… [handoff truncated; recent turns below are authoritative]",
      };
      changed = true;
    } else if (e.type === "message" && e.role === "user" && iIsOldUser(bestIdx, lastUser)) {
      // Only ancient user turns, and only when nothing else will shrink.
      working[bestIdx] = {
        ...e,
        content: e.content.map((b) =>
          b.type === "text" && b.text.length > keepChars
            ? {
                ...b,
                text:
                  b.text.slice(0, keepChars) +
                  `\n… [earlier user message truncated — see HANDOFF Goals]`,
              }
            : b,
        ),
      };
      changed = true;
    } else {
      break;
    }
  }
  return { events: working, changed };
}

function iIsOldUser(idx: number, lastUser: number): boolean {
  return lastUser < 0 || idx < lastUser;
}

function payloadLen(e: Event): number {
  if (e.type === "tool_result") return e.content.length;
  if (e.type === "compaction") return e.summary.length;
  if (e.type === "message") {
    return e.content.reduce((n, b) => n + (b.type === "text" ? b.text.length : 0), 0);
  }
  return 0;
}

/** Higher = safer to shrink. Negative = protected. */
function truncationPriority(e: Event, idx: number, lastUser: number): number {
  if (e.type === "plan") return -1;
  // A pinned message is protected from payload truncation outright.
  if (e.type === "message" && e.pinned) return -1;
  if (e.type === "message" && e.role === "user") {
    if (idx >= lastUser && lastUser >= 0) return -1;
    return 1; // old user asks — last resort only
  }
  if (e.type === "tool_result") {
    // Fold stubs are safe to collapse further (artifactRef retained in text).
    if (e.content.startsWith("[folded tool_result")) return 11;
    if (e.name === "bash" || e.name === "grep" || e.name === "glob") return 10;
    if (e.name === "read_file" || e.name === "read_artifact") return 8;
    return 7;
  }
  if (e.type === "message" && e.role === "assistant") return 5;
  if (e.type === "compaction") return 3;
  return 0;
}

/** Drop image attachments on events before the recent cutoff (text remains). */
function stripOlderImages(
  events: Event[],
  keepMessages: number,
): { events: Event[]; removed: number } {
  const cutoff = findCutoff(events, keepMessages);
  if (cutoff <= 0) return { events, removed: 0 };
  let removed = 0;
  const out = events.map((e, idx) => {
    if (idx >= cutoff) return e;
    // A pinned message keeps its images too (the anchor is kept intact).
    if (e.type === "message" && e.pinned) return e;
    if ((e.type === "message" || e.type === "tool_result") && e.images?.length) {
      removed += e.images.length;
      return { ...e, images: undefined };
    }
    return e;
  });
  return { events: out, removed };
}

/**
 * Hard-trim a transcript copy to fit `budget` tokens (never mutates input):
 * fold tool_results over dropping turns; when turns drop, replace with a
 * structured handoff. Keep latest plan + last user turn and everything after.
 */
export function trimEventsToBudget(
  events: Event[],
  budget: number,
  opts: {
    keepRecentMessages?: number;
    /** Token tail kept verbatim (primary criterion, `keepRecentMessages` is
     * then a floor). Capped at half the budget and halved on every escalation
     * step, so it can never stop the trim from fitting. Unset → legacy
     * count-only ladder. */
    keepRecentTokens?: number;
    estimateTokens?: (text: string) => number;
  } = {},
): { events: Event[]; trimmed: boolean; foldedCount: number } {
  const est = opts.estimateTokens ?? defaultTokenEstimator;
  const initialKeep = opts.keepRecentMessages ?? 8;
  if (budget <= 0) return { events: events.slice(), trimmed: false, foldedCount: 0 };
  const baseKeepTokens =
    opts.keepRecentTokens !== undefined && opts.keepRecentTokens > 0
      ? Math.min(opts.keepRecentTokens, Math.floor(budget / 2))
      : undefined;

  let foldedCount = 0;
  let trimmed = false;
  let working = events;
  const over = (): boolean => estimateEventTokens(working, est) > budget;

  // Never shrink the keep window below 2 (≈ last user + reply): dropping the
  // active user request is the #1 cause of post-compact task derailment.
  const ladder = uniqueDescending([initialKeep, 6, 4, 2]).filter((k) => k >= 2);
  for (let step = 0; step < ladder.length; step++) {
    const keep = ladder[step]!;
    if (!over()) break;
    const cutOpts = {
      keepRecentTokens:
        baseKeepTokens === undefined ? undefined : Math.floor(baseKeepTokens / 2 ** step),
      estimateTokens: est,
    };
    const folded = foldToolResults(working, {
      keepRecentMessages: keep,
      minChars: keep <= 4 ? 80 : 160,
      ...cutOpts,
    });
    working = folded.events;
    foldedCount += folded.foldedCount;
    if (folded.foldedCount > 0) trimmed = true;

    let guard = 0;
    while (over() && guard++ < 32) {
      let rawCutoff = findCutoff(working, keep, cutOpts);
      // Token mode returns 0 when the estimator says everything fits — but
      // `over()` just measured the opposite, so fall back to the count cutoff.
      if (rawCutoff <= 0 && cutOpts.keepRecentTokens !== undefined) {
        rawCutoff = findCutoff(working, keep);
      }
      const lastUser = findLastUserMessageIndex(working);
      // Do not cut into the last user turn (or anything after it).
      const cutoff =
        lastUser >= 0 ? Math.min(rawCutoff, lastUser) : rawCutoff;
      if (cutoff <= 0) break;
      const drop = working.slice(0, cutoff);
      const recent = working.slice(cutoff);
      const priorSummary =
        working[0]?.type === "compaction" && working[0].kind === "summary"
          ? working[0].summary
          : undefined;
      // Exclude prior compaction blobs from re-extraction — they'd explode the
      // stub. Semantics come from a capped merge of prior head + fresh handoff.
      const dropSansCompaction = drop.filter((e) => e.type !== "compaction");
      // Cap the stub relative to the remaining budget so the handoff itself
      // cannot consume the whole window (esp. tiny test / small-model budgets).
      const stubCharCap = Math.min(
        HANDOFF_MAX_CHARS,
        Math.max(500, Math.floor(budget * 2)),
      );
      const stub: Event = {
        type: "compaction",
        kind: "summary",
        summary: buildTrimStub(priorSummary, dropSansCompaction, stubCharCap),
      };
      const plan = extractPlan(drop) ?? extractPlan(recent);
      const recentHasPlan = recent.some((e) => e.type === "plan");
      const recentClean =
        recent[0]?.type === "compaction" ? recent.slice(1) : recent;
      // Pinned messages in the dropped range are carried verbatim after the
      // handoff stub — a pinned user requirement survives every trim intact.
      const carriedPins = drop.filter(
        (e): e is Extract<Event, { type: "message" }> =>
          e.type === "message" && e.pinned === true,
      );
      const ledgerEv = ledgerFromDropped(drop);
      working =
        plan && !recentHasPlan
          ? [stub, ...(ledgerEv ? [ledgerEv] : []), ...carriedPins, { type: "plan", steps: plan }, ...recentClean]
          : [stub, ...(ledgerEv ? [ledgerEv] : []), ...carriedPins, ...recentClean];
      trimmed = true;
    }

    if (over()) {
      const stripped = stripOlderImages(working, keep);
      if (stripped.removed > 0) {
        working = stripped.events;
        trimmed = true;
      }
    }
  }

  if (over()) {
    // Still over: fold even inside the protected tail (tool dumps only).
    const folded = foldToolResults(working, {
      keepRecentMessages: 1,
      minChars: 80,
    });
    working = folded.events;
    foldedCount += folded.foldedCount;
    if (folded.foldedCount > 0) trimmed = true;
  }

  if (over()) {
    const shrunk = truncateOversizedPayloads(working, budget, est);
    if (shrunk.changed) {
      working = shrunk.events;
      trimmed = true;
    }
  }

  return { events: working, trimmed, foldedCount };
}

function uniqueDescending(nums: number[]): number[] {
  return [...new Set(nums.map((n) => Math.max(0, Math.floor(n))))].sort((a, b) => b - a);
}

function findLastUserMessageIndex(events: Event[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "message" && e.role === "user") return i;
  }
  return -1;
}

const HANDOFF_MAX_CHARS = 4_000;
const PRIOR_HANDOFF_HEAD = 1_800;

function capText(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

/** Merge a prior summary head with a fresh handoff, hard-capped so repeated
 * trims cannot explode the stub (that itself would defeat compression). */
function buildTrimStub(
  prior: string | undefined,
  dropped: Event[],
  maxChars: number = HANDOFF_MAX_CHARS,
): string {
  const handoff = buildLocalHandoffSummary(dropped, maxChars);
  if (!prior?.trim()) return handoff;
  const priorHead = capText(prior.trim(), Math.min(PRIOR_HANDOFF_HEAD, Math.floor(maxChars / 3)));
  // Prefer the newer handoff body; keep prior only as a short prefix so
  // earlier Goals / Critical are not lost entirely.
  return capText(`${priorHead}\n\n---\nLater trim:\n${handoff}`, maxChars);
}

/**
 * Deterministic handoff when turns are dropped without an LLM summariser.
 * Same section shape as SUMMARY_SYSTEM_PROMPT so resume UX stays consistent.
 */

/** Merge tool-call extraction with any prior `file_ledger` events in `drop`. */
export function ledgerFromDropped(drop: Event[]): Extract<Event, { type: "file_ledger" }> | null {
  let merged: FileLedger = { read: [], modified: [] };
  for (const e of drop) {
    if (e.type === "file_ledger") {
      merged = mergeFileLedgers(merged, { read: e.read, modified: e.modified });
    }
  }
  const fromTools = extractFileLedger(drop.filter((e) => e.type !== "compaction" && e.type !== "file_ledger"));
  merged = mergeFileLedgers(merged, fromTools);
  if (merged.read.length === 0 && merged.modified.length === 0) return null;
  return { type: "file_ledger", read: merged.read, modified: merged.modified };
}

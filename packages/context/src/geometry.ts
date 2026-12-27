import { formatCompactionActiveWork } from "./activeWork.js";

// Context window estimation and compaction trigger geometry.

import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import type { ChatProvider, ProviderMessage, ProviderToolDef } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import { estimateTokens as defaultTokenEstimator, mediaTokenEstimate } from "./tokens.js";
import { truncateToolCallInput } from "./toolInput.js";

export interface CacheFriendlySummaryPrefix {
  messages: ProviderMessage[];
  systemPrompt?: string | undefined;
  systemPromptBlocks?: string[] | undefined;
  tools?: ProviderToolDef[] | undefined;
  promptCacheKey?: string | undefined;
  cacheControl?: boolean | undefined;
}

export interface CompactionOptions {
  /** Escalation rung for forced-shrink depth (0 = standard gear). Callers
   * pass the session's consecutive-failure streak so retries dig deeper. */
  shrinkRung?: number | undefined;
  contextWindow: number;
  /** Message floor of the verbatim tail (default 5 in token mode). Passing
   * ONLY this (no `keepRecentTokens`) keeps the legacy count-only cutoff. */
  keepRecentMessages?: number | undefined;
  /** Token budget of the verbatim tail, the primary retention criterion.
   * Default `defaultKeepRecentTokens(contextWindow)`. 0 = count-only with the
   * default floor. */
  keepRecentTokens?: number | undefined;
  estimateTokens?: ((text: string) => number) | undefined;
  summariser?: ChatProvider | undefined;
  summaryModel?: string | undefined;
  force?: boolean | undefined;
  extraInstructions?: string | undefined;
  cacheFriendlyPrefix?: CacheFriendlySummaryPrefix | undefined;
  /** Cancellation for the summary stream(s): user-initiated cancel on a
   * foreground compaction, supersede/dispose on a background pre-compaction.
   * Aborting abandons the run — no partial result is applied. */
  signal?: AbortSignal | undefined;
  /** Provider already rejected or is about to: shrink even when the local
   * estimate is under the trigger and the summariser failed. */
  mustShrink?: boolean | undefined;
}

export interface CompactionDecision {
  shouldCompact: boolean;
  estimatedTokens: number;
  reason: string;
}

export function shouldCompact(events: Event[], opts: CompactionOptions): CompactionDecision {
  const est = opts.estimateTokens ?? defaultTokenEstimator;
  const tokens = estimateEventTokens(events, est);
  return {
    estimatedTokens: tokens,
    shouldCompact: tokens >= opts.contextWindow,
    reason: tokens >= opts.contextWindow ? `tokens ${tokens} >= window ${opts.contextWindow}` : `tokens ${tokens} < window ${opts.contextWindow}`,
  };
}

// ---------------------------------------------------------------------------
// Compaction trigger geometry — ONE place for every coefficient. Feeds
// `compactionGeometry`, the single function turning a model window + config
// into the concrete trigger set every caller shares.
// ---------------------------------------------------------------------------

/** Default fraction of the context window at which we compact, unless the
 * config overrides it via `compactionThreshold`. */
export const DEFAULT_COMPACTION_FRACTION = 0.92;
/** Pre-compaction lead: how far below the hard trigger the background summary
 * starts. Fixed because the lead covers summary generation time plus worst-case
 * transcript growth during it — neither scales with the window (a burst of
 * large file reads arrives just as fast in a 1M window as in a 128k one) — but
 * capped at 30% of the window so a small window still summarizes mostly fresh
 * growth instead of re-condensing the previous cycle. */
export const PRECOMPUTE_LEAD_TOKENS = 60_000;
export const PRECOMPUTE_LEAD_WINDOW_SHARE = 0.3;
/** The most text a swapped-in summary may keep verbatim beside it, as a share
 * of the compaction budget: a held background summary whose tail outgrows
 * this is stale — replace it with a newer one rather than discovering at
 * reuse time that the splice no longer fits. */
export const PRECOMPUTED_TAIL_SHARE = 0.4;
/** Failed background summaries after which no new one starts until the next
 * foreground compaction — counted apart from the auto-compact circuit breaker,
 * which guards the foreground path. */
export const PRECOMPUTE_MAX_FAILURES = 2;
/** @deprecated Lead-based soft trigger; kept for the coefficient audit. */
export const SOFT_COMPACTION_RATIO = 0.85;
/** Provider-reported-input safety net: force a compaction when the gateway
 * says the last request already used this fraction of the window, even if the
 * local estimate under-counted. */
export const PROVIDER_INPUT_COMPACTION_RATIO = 0.9;
/** Default verbatim tail kept after a cut, as a fraction of the window so
 * the retained context scales with the model instead of being fixed. */
export const KEEP_RECENT_TOKENS_RATIO = 0.15;

/** Hard-trim the provider prompt to this fraction of the usable budget to
 * absorb estimator lag vs. the gateway's tokenizer. */
export const HARD_TRIM_RATIO = 0.8;
/** Forced-shrink target ratios by escalation rung. The first forced
 * compaction aims at the standard half-window gear; when compaction keeps
 * failing to hold (the fail streak the breaker counts), retries escalate to
 * deeper gears instead of repeating a shrink that already proved
 * insufficient — fewer dead-end retries before the breaker has to trip. */
export const FORCED_SHRINK_RUNG_RATIOS: readonly number[] = [0.5, 0.4, 0.3];
/** Standard gear, kept exported for the task-boundary trigger sizing. */
export const FORCED_SHRINK_RATIO = FORCED_SHRINK_RUNG_RATIOS[0]!;

/** Forced-shrink target for escalation `rung` (clamped to the ladder). The
 * result never exceeds the trigger and never drops below the 8k floor a
 * usable session needs. */
export function forcedShrinkTarget(trigger: number, rung = 0): number {
  const idx = Math.min(Math.max(0, Math.floor(rung)), FORCED_SHRINK_RUNG_RATIOS.length - 1);
  const ratio = FORCED_SHRINK_RUNG_RATIOS[idx]!;
  return Math.min(trigger, Math.max(8_000, Math.floor(trigger * ratio)));
}

/** Floor for any derived trigger so a tiny/unknown window still leaves room. */
const MIN_TRIGGER_TOKENS = 4_000;

/** The concrete compaction trigger set derived from a model window + config.
 * Every auto-compaction caller shares this so their thresholds can't drift. */
export interface CompactionGeometry {
  /** The effective context window (config override or model lookup). */
  window: number;
  /** The fraction applied (config `compactionThreshold` or the default). */
  fraction: number;
  /** Output tokens reserved so we compact before the provider would reject. */
  outputReserve: number;
  /** Usable window after reserving output (never below the floor). */
  hardUsable: number;
  /** The hard trigger: compact synchronously at/above this token count. */
  hardTrigger: number;
  /** The soft trigger: pre-compact in the background at/above this count. */
  softTrigger: number;
}

/** Compute the shared compaction trigger geometry. Pure and side-effect free
 * so both the session and tests can call it. */
export function compactionGeometry(input: {
  window: number;
  /** `config.compactionThreshold` (fraction of the window). */
  thresholdFraction?: number | undefined;
  /** `config.maxTokens` — the request output cap. Compaction reserve does
   * not deduct this ceiling; it reserves the observed or typical need. */
  maxTokens?: number | undefined;
  /** Model's max output tokens, used as a ceiling on the reserve. */
  maxOutputTokens?: number | undefined;
  /** Last observed completion size, when known. */
  outputNeedTokens?: number | undefined;
  /** Per-model absolute trigger in tokens (capability `autoCompactScope`).
   * Replaces the fraction-derived trigger when declared; still clamped to
   * the usable window so a declaration can never push compaction past what
   * fits. */
  triggerTokens?: number | undefined;
}): CompactionGeometry {
  const window = input.window;
  const fraction = input.thresholdFraction ?? DEFAULT_COMPACTION_FRACTION;
  const typicalNeed = 8_192;
  const observed = input.outputNeedTokens;
  const need = observed !== undefined && observed > 0 ? observed : typicalNeed;
  const ceiling = input.maxOutputTokens ?? typicalNeed;
  const outputReserve = Math.max(1_024, Math.min(need, Math.max(ceiling, 1_024)));
  const hardUsable = Math.max(MIN_TRIGGER_TOKENS, window - outputReserve);
  const fractionTrigger = Math.floor(window * fraction);
  const hardTrigger = Math.min(hardUsable, input.triggerTokens !== undefined ? Math.floor(input.triggerTokens) : fractionTrigger);
  // The soft trigger never drops below half the hard trigger: a lead that
  // large would summarize nearly the same span the previous cycle condensed.
  const lead = Math.min(PRECOMPUTE_LEAD_TOKENS, Math.floor(window * PRECOMPUTE_LEAD_WINDOW_SHARE));
  const softTrigger = Math.max(Math.floor(hardTrigger / 2), hardTrigger - lead);
  return {
    window,
    fraction,
    outputReserve,
    hardUsable,
    hardTrigger,
    softTrigger,
  };
}

/**
 * History-compaction hard trigger. Distinct from {@link SendHardBudget} so
 * callers cannot accidentally `min()` a per-request send ceiling into the
 * auto-compact trigger (that double-counts system/output reserves).
 */
export type CompactionHardTrigger = number & {
  readonly __compactionHardTrigger: unique symbol;
};

/** Per-request provider send ceiling — never use as a compaction trigger. */
export type SendHardBudget = number & {
  readonly __sendHardBudget: unique symbol;
};

export function asCompactionHardTrigger(n: number): CompactionHardTrigger {
  return n as CompactionHardTrigger;
}

export function asSendHardBudget(n: number): SendHardBudget {
  return n as SendHardBudget;
}

/** When provider-reported input / local estimate exceeds this, shrink the
 * send budget so hard-trim absorbs tokenizer lag. */
export const ESTIMATOR_CALIBRATION_RATIO = 1.05;

/** Split the cached system prompt into the exact block list and joined string
 * the main provider wire request sends (`staticPrefix` + `stableContext`).
 * Compaction summaries and token counting reuse this split so their cached
 * prefix starts with the same bytes as the conversation turn. */
export function splitCachedSystemPrompt(sys: { staticPrefix?: string | undefined; stableContext?: string | undefined } | null | undefined): {
  systemPrompt?: string | undefined;
  systemPromptBlocks?: string[] | undefined;
} {
  if (!sys) return {};
  const blocks = [sys.staticPrefix, sys.stableContext].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  if (blocks.length === 0) return {};
  const separator = typeof sys.staticPrefix === "string" && sys.staticPrefix.endsWith("\n") ? "\n" : "\n\n";
  return { systemPrompt: blocks.join(separator), systemPromptBlocks: blocks };
}

/** Unified compaction policy: geometry + shared coefficients. */
export interface CompactionPolicy {
  geometry: CompactionGeometry;
  /** Same as `geometry.hardTrigger`, branded so it can't mix with send budgets. */
  hardTrigger: CompactionHardTrigger;
  softTrigger: number;
  calibrationRatio: number;
  providerInputRatio: number;
  hardTrimRatio: number;
}

/** Resolve every compaction coefficient from window + config in one place. */
export function resolveCompactionPolicy(input: {
  window: number;
  thresholdFraction?: number | undefined;
  maxTokens?: number | undefined;
  maxOutputTokens?: number | undefined;
  outputNeedTokens?: number | undefined;
}): CompactionPolicy {
  const geometry = compactionGeometry(input);
  return {
    geometry,
    hardTrigger: asCompactionHardTrigger(geometry.hardTrigger),
    softTrigger: geometry.softTrigger,
    calibrationRatio: ESTIMATOR_CALIBRATION_RATIO,
    providerInputRatio: PROVIDER_INPUT_COMPACTION_RATIO,
    hardTrimRatio: HARD_TRIM_RATIO,
  };
}

/** Providers bill a downscaled image at roughly 1–1.6K tokens; base64 length
 * says nothing about it. */

/** Last completion size from a usage event, used as the compaction output reserve. */
export function lastObservedOutputTokens(events: readonly Event[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type !== "usage") continue;
    if ((event as { rollup?: boolean | undefined }).rollup) continue;
    const output = (event as { usage?: { output?: number | undefined } | undefined }).usage?.output;
    if (typeof output === "number" && output > 0) return output;
  }
  return undefined;
}

export function estimateEventTokens(events: readonly Event[], estimate: (s: string) => number): number {
  let total = 0;
  for (const e of events) {
    total += estimate(serializeEventForEstimate(e));
    if ((e.type === "message" || e.type === "tool_result") && e.images) {
      for (const img of e.images) {
        if (img.displayOnly) continue;
        total += mediaTokenEstimate(img.mediaType, img.base64 ?? "");
      }
    }
  }
  return total;
}

/** Text form a user_bash entry takes on the wire — shared by the estimator so
 * context pressure matches what the model actually receives. */
export function userBashWireText(e: { command: string; output: string; cancelled: boolean; exitCode: number | null }): string {
  let text = `Ran \`${e.command}\`\n`;
  text += e.output ? `\`\`\`\n${e.output}\n\`\`\`` : "(no output)";
  if (e.cancelled) text += "\n\n(command cancelled)";
  else if (e.exitCode !== null && e.exitCode !== 0) text += `\n\n(exit code ${e.exitCode})`;
  return text;
}

/** Text form a browser_direct entry takes on the wire — same passive-note
 * shape as user_bash: the user drove the browser themselves, the output is
 * what later turns reason over. */
export function browserDirectWireText(e: { command: string; output: string; ok: boolean }): string {
  let text = `Browser \`/browser ${e.command}\`\n`;
  text += e.output ? `\`\`\`\n${e.output}\n\`\`\`` : "(no output)";
  if (!e.ok) text += "\n\n(action failed)";
  return text;
}

function serializeEventForEstimate(e: Event): string {
  switch (e.type) {
    case "message":
      // Match the send path: reasoning text is replayed on Chat/Gemini even
      // without a signature; signed blocks also carry the signature blob.
      // Leaving either out undercounts thinking-heavy sessions, so compaction
      // triggers late and the kept tail blows the budget it was cut to.
      return e.content
        .map((b) => {
          if (b.type === "text") return b.text;
          if (b.type === "reasoning") return b.text + (b.signature ?? "");
          if (b.type === "tool_use") {
            return JSON.stringify({
              ...b,
              input: truncateToolCallInput(b.input),
            });
          }
          return JSON.stringify(b);
        })
        .join("\n");
    case "message_delta":
      if (e.delta.type === "reasoning") return "";
      if (e.delta.type === "text") return e.delta.text;
      return e.delta.partialJson;
    case "tool_call":
      // The assistant `tool_use` block is what the provider request carries.
      // Counting the parallel tool_call event would bill the same call twice.
      return "";
    case "tool_result":
      return e.content;
    case "plan":
      return JSON.stringify(e.steps);
    case "usage":
      return JSON.stringify(e.usage);
    case "compaction":
      return `${e.summary}\n${formatCompactionActiveWork(e.activeWork)}`;
    case "token_budget_reset":
      return e.message;
    case "compaction_diagnostic":
      // Control telemetry — never sent to the provider, so zero context cost.
      return "";
    case "branch_summary":
      return e.summary;
    case "branch":
      return "";
    case "label":
      return "";
    case "status":
      return e.status;
    case "error":
      return e.message;
    case "mode":
      return `mode:${e.mode}`;
    case "mode_request":
      return `mode_request:${e.mode}`;
    case "goal_request":
      return `goal_request:${e.objective}`;
    case "goal_progress":
      return `goal_progress:${e.round}:${e.status}`;
    case "edit_delta":
    case "bash_output":
    case "user_bash_output":
      return "";
    case "user_bash":
      // Excluded entries are transcript-only: they never reach the provider,
      // so they must not press on the context budget either.
      return e.excludeFromContext ? "" : userBashWireText(e);
    case "browser_direct":
      return browserDirectWireText(e);
    case "model":
      return `model:${e.model}${e.providerId ? `@${e.providerId}` : ""}`;
    case "attempt":
    case "retry":
    case "activity":
    // Audit-only frame: never reaches the provider, so it must not press on
    // the context budget either.
    case "budget_exceeded":
    case "policy_verdict":
    case "stop_continue":
    case "interrupted_run":
    case "content_replacement":
    case "subagent":
    case "followup":
    case "pin":
    case "plugin_ui":
    case "tool_surface":
    case "tool_activation":
    case "degeneration":
    case "undo_boundary":
    case "workspace_files":
    case "system_notice":
    case "rewind":
    case "context_edit":
    case "goal_status":
    case "tool_started":
    case "permission_decision":
    case "tool_invocation":
    case "permission_mode":
    case "hook_execution":
    case "hook_rewrite":
    case "extension_audit":
    case "net_proxy":
    case "log_gap":
    case "context_injection":
    case "file_ledger":
    case "doom_loop":
    case "turn_budget":
    case "provider_failover":
    case "provider_capability_degraded":
      // Control events — not sent to the provider, so zero context cost.
      return "";
    case "request":
    case "request_input":
      // Pure timing/input-audit metadata — never sent to the provider, so zero cost.
      return "";
    case "team_message":
      // Team chatter is persisted for auditing but never sent to the
      // provider, so it costs zero context. Counting it here would compact
      // early for tokens the model never sees.
      return "";
  }
}

/** Whether a usage update should trigger compaction. Fires a bit before the
 * hard window so the next request does not overshoot.
 *
 * `window` is the model context window: the measured prompt already includes
 * the system prompt, so a system-subtracted budget fires ~2× early. Pressure
 * measures the WHOLE prompt, not the full-price lane — in a warm-cache
 * session `input` collapses to the new-token delta while the cached bulk
 * still occupies the window, so `promptTokens` (lane sum as fallback) is the
 * only correct numerator. */
export function usageSignalsCompact(usage: UsageInfo, window: number): boolean {
  const promptTotal = usage.promptTokens ?? (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  if (promptTotal <= 0 || window <= 0) return false;
  return promptTotal >= Math.floor(window * PROVIDER_INPUT_COMPACTION_RATIO);
}

/** Mid-run auto-compact pressure, aligned with session `maybeCompact`:
 * transcript estimate vs `hardTrigger`, provider input vs `window × 0.9`.
 * Never add system-prompt tokens to the transcript side or compare provider
 * input against `hardBudget` — that double-counts the system prompt. */
export function midRunCompactPressure(input: { transcriptTokens: number; lastInputTokens: number; hardTrigger: number; contextWindow: number }): boolean {
  if (input.transcriptTokens >= input.hardTrigger) return true;
  if (input.lastInputTokens <= 0) return false;
  return usageSignalsCompact({ input: input.lastInputTokens, output: 0 }, input.contextWindow);
}

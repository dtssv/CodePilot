// Adjudication chain execution: hooks that RETURN a decision the engine
// adopts, as distinct from notification hooks that only observe. The chain
// contract:
//
// - Entries execute in tier order — managed, then user, then builtin —
//   stable in config order within each tier.
// - Within one tier a later hook may override an earlier one (same privilege
//   domain; "the last word up the chain" is the decision).
// - Across tiers the strictness is monotone: once a tier boundary passes
//   with the running decision at deny, lower tiers cannot loosen it. The
//   attempt is rejected, audited, and surfaced as a warning — a managed deny
//   that user hooks could rewrite would be no floor at all.
// - `ask` is the absence of adjudication: it neither constrains later hooks
//   nor settles the decision. Baseline entering the chain is always the
//   internal ask, so every allow/deny here is hook-made.
// - Observer-mode entries never adjudicate: their output is discarded, the
//   attempt surfaced. Failure semantics: a crashing hook is skipped with a
//   warning and the chain continues (the internal ask remains as the safe
//   fallback — unlike PreToolUse, no gate disappears here); an explicit
//   `failClosed: true` entry instead fails the whole adjudication to deny.
// - The chain has a wall-clock budget. Exhausting it abandons the remaining
//   hooks and falls back to the internal decision: the prompt is still a
//   safe gate, and a hung hook must not hang the session.

import type {
  HookEntryConfig,
  HookTier,
  PermissionCheckHookInput,
  SystemPromptSectionHookInput,
  TurnErrorHookInput,
} from "@codepilot/contracts/hooks.js";
import { extractJson, type HookRawResult } from "./hooks-handlers.js";
import { hookLabel, type HookEntry } from "./hookEvents.js";
import type { HookEventContext } from "./hookEventContext.js";

/** Overall wall-clock budget for one adjudication chain. Generous enough for
 * command hooks on cold process spawns, small enough that a hung hook cannot
 * stall tool execution meaningfully. */
export const ADJUDICATION_CHAIN_BUDGET_MS = 15_000;

export type PermissionChainDecision = "allow" | "ask" | "deny";

export interface PermissionChainResult {
  decision: PermissionChainDecision;
  reason?: string;
  /** Hook label whose output settled the decision, when one did. */
  decidedBy?: string;
  warnings: string[];
  /** Audit annotations: tier-crossing rejections and neutralized observer
   * output, in chain order. */
  rewrites: string[];
}

/** Derive the effective tier of one entry. Provenance is authoritative;
 * an explicit `tier` may only weaken it — self-promotion into managed would
 * let user config rewrite managed floors, so the stronger claim is ignored. */
export function effectiveHookTier(entry: HookEntryConfig): HookTier {
  const rank: Record<HookTier, number> = { managed: 0, user: 1, builtin: 2 };
  let derived: HookTier = "user";
  const prov = entry.provenance;
  if (prov?.kind === "config" && prov.layer === "managed") derived = "managed";
  else if (prov?.kind === "plugin") derived = "builtin";
  if (entry.tier !== undefined && rank[entry.tier] > rank[derived]) return entry.tier;
  return derived;
}

function parseChainOutput(r: HookRawResult): { decision: PermissionChainDecision; reason?: string } | null {
  const json = extractJson(r.stdout);
  if (!json) return null;
  const d = json.decision;
  if (d !== "allow" && d !== "ask" && d !== "deny") return null;
  return {
    decision: d,
    ...(typeof json.reason === "string" ? { reason: json.reason } : {}),
  };
}

/** Execute the PermissionCheck adjudication chain for one ask. */
export async function runPermissionCheckChain(
  ctx: HookEventContext,
  entries: readonly HookEntry[],
  input: PermissionCheckHookInput,
): Promise<PermissionChainResult> {
  const warnings: string[] = [];
  const warn = (message: string): void => {
    warnings.push(message);
    // Live channel: session wires this to persisted, user-visible warnings.
    ctx.runner.onWarning?.(message);
  };
  const rewrites: string[] = [];
  const tierOrder: HookTier[] = ["managed", "user", "builtin"];
  const sorted = [...entries].sort(
    (a, b) => tierOrder.indexOf(effectiveHookTier(a)) - tierOrder.indexOf(effectiveHookTier(b)),
  );
  let running: PermissionChainDecision = "ask";
  let reason: string | undefined;
  let decidedBy: string | undefined;
  let denyFloor = false;
  let lastTier: HookTier | null = null;
  const deadline = Date.now() + ADJUDICATION_CHAIN_BUDGET_MS;

  for (const h of sorted) {
    const tier = effectiveHookTier(h);
    // A deny surviving a tier boundary is final for every lower tier — lower
    // hooks cannot change the outcome, so they do not even run (each one is
    // a process spawn; executing them only to reject their output would be
    // pure cost). Same-tier peers still execute: they may override.
    if (lastTier !== null && tier !== lastTier && running === "deny") denyFloor = true;
    if (denyFloor && tier !== lastTier) {
      rewrites.push(`${tier}-tier hooks skipped: a higher-tier deny is final`);
      break;
    }
    lastTier = tier;
    if (Date.now() > deadline) {
      warn(
        `PermissionCheck chain exceeded its ${ADJUDICATION_CHAIN_BUDGET_MS}ms budget; ` +
          `remaining hooks skipped, falling back to the internal decision`,
      );
      return { decision: "ask", warnings, rewrites };
    }
    const r = await ctx.runner.runHook(h, { ...input, input: input.input as Record<string, unknown> });
    const label = hookLabel(h);
    if (r.timedOut || r.untrusted === true || (r.code !== null && r.code !== 0 && r.code !== 2)) {
      const failure = r.timedOut ? "timed out" : r.untrusted === true ? "not trusted" : `exited ${r.code}`;
      if (h.mode !== "observer" && h.failClosed === true) {
        const why = `PermissionCheck hook "${label}" ${failure} (failClosed)`;
        warn(why);
        return { decision: "deny", reason: why, decidedBy: label, warnings, rewrites };
      }
      warn(`PermissionCheck hook "${label}" ${failure}`);
      continue;
    }
    const output = parseChainOutput(r);
    if (output === null) continue;
    // Observer entries never reach this point with output: the runner
    // neutralizes every effect channel they emit before the chain sees it.
    if (output.decision === "ask") continue;
    running = output.decision;
    reason = output.reason;
    decidedBy = label;
    // A settled decision ends the chain within the tier only when nothing
    // later in the same tier overrides — cheaper to keep executing than to
    // predict, and tier peers are rare; execution continues.
  }
  return {
    decision: running,
    ...(reason !== undefined ? { reason } : {}),
    ...(decidedBy !== undefined ? { decidedBy } : {}),
    warnings,
    rewrites,
  };
}

export interface SectionChainResult {
  /** The section text after adjudication; null when the chain deleted the
   * section. Equals the input text when no hook rewrote anything. */
  text: string | null;
  /** True when any hook rewrote or deleted — the audit discriminator between
   * a chain that merely ran and a chain that changed what the model reads. */
  rewritten: boolean;
  warnings: string[];
  /** Audit annotations: tier-crossing resurrection blocks and neutralized
   * observer output, in chain order. */
  rewrites: string[];
}

function parseSectionOutput(r: HookRawResult): { text: string | null } | null | "no-opinion" {
  const json = extractJson(r.stdout);
  if (!json) return "no-opinion";
  if (!("text" in json)) return "no-opinion";
  if (json.text === null) return { text: null };
  if (typeof json.text === "string") return { text: json.text };
  return null;
}

/** Execute the SystemPromptSection adjudication chain for one section.
 * Text flows through the chain: each hook sees the text as rewritten by the
 * hooks before it, so rewrites compose in tier order rather than clobbering
 * blind. Deletion (null or empty text) is the only tier-floored outcome —
 * once a tier boundary passes with the section deleted, lower tiers do not
 * even run: removal of policy text is the operation higher tiers must be
 * able to make stick, while replacement text stays freely rewritable under
 * audit. */
export async function runSystemPromptSectionChain(
  ctx: HookEventContext,
  entries: readonly HookEntry[],
  input: SystemPromptSectionHookInput,
): Promise<SectionChainResult> {
  const warnings: string[] = [];
  const warn = (message: string): void => {
    warnings.push(message);
    ctx.runner.onWarning?.(message);
  };
  const rewrites: string[] = [];
  const tierOrder: HookTier[] = ["managed", "user", "builtin"];
  const sorted = [...entries].sort(
    (a, b) => tierOrder.indexOf(effectiveHookTier(a)) - tierOrder.indexOf(effectiveHookTier(b)),
  );
  // Empty input text is deletion-equivalent from the start — normalized here
  // so the tier floor below only ever compares null against text.
  let current: string | null = input.text.length === 0 ? null : input.text;
  let rewritten = false;
  let deletionFloor = false;
  let lastTier: HookTier | null = null;
  const deadline = Date.now() + ADJUDICATION_CHAIN_BUDGET_MS;

  for (const h of sorted) {
    const tier = effectiveHookTier(h);
    if (lastTier !== null && tier !== lastTier && current === null) deletionFloor = true;
    if (deletionFloor && tier !== lastTier) {
      rewrites.push(`${tier}-tier hooks skipped: a higher-tier deletion is final`);
      break;
    }
    lastTier = tier;
    if (Date.now() > deadline) {
      warn(
        `SystemPromptSection chain exceeded its ${ADJUDICATION_CHAIN_BUDGET_MS}ms budget; ` +
          `remaining hooks skipped, section keeps its pre-chain text`,
      );
      return { text: input.text, rewritten: false, warnings, rewrites };
    }
    const r = await ctx.runner.runHook(h, {
      event: input.event,
      section: input.section,
      order: input.order,
      text: current,
      toolNames: input.toolNames,
      cwd: input.cwd,
    } as unknown as Record<string, unknown>);
    const label = hookLabel(h);
    if (r.timedOut || r.untrusted === true || (r.code !== null && r.code !== 0 && r.code !== 2)) {
      const failure = r.timedOut ? "timed out" : r.untrusted === true ? "not trusted" : `exited ${r.code}`;
      if (h.mode !== "observer" && h.failClosed === true) {
        warn(`SystemPromptSection hook "${label}" ${failure} (failClosed) — section keeps its pre-chain text`);
        return { text: input.text, rewritten: false, warnings, rewrites };
      }
      warn(`SystemPromptSection hook "${label}" ${failure}`);
      continue;
    }
    const output = parseSectionOutput(r);
    if (output === null) {
      warn(`SystemPromptSection hook "${label}" returned malformed output — ignored`);
      continue;
    }
    if (output === "no-opinion") continue;
    const next = output.text === "" ? null : output.text;
    if (next === current) continue;
    // Empty-string and null both mean deletion — the section is gone either
    // way, and treating them differently would open a resurrection path
    // around the tier floor through the empty string.
    if (next === null && current !== null) {
      rewrites.push(`${label} deleted section "${input.section}"`);
    }
    current = next;
    rewritten = true;
  }
  return { text: current, rewritten, warnings, rewrites };
}

export interface TurnErrorChainResult {
  decision: "end" | "retry";
  delayMs: number;
  reason?: string;
  /** Hook label whose output settled the decision, when one did. */
  decidedBy?: string;
  /** True when the chain outcome differs from the kernel baseline — the
   * audit discriminator between a chain that merely ran and one that
   * changed whether the turn survives. */
  overridden: boolean;
  warnings: string[];
  /** Audit annotations: tier-floor skips, delay clamps, and decision flips,
   * in chain order. */
  rewrites: string[];
}

function parseTurnErrorOutput(
  r: HookRawResult,
): { decision: "end" | "retry"; delayMs?: number; reason?: string } | null | "no-opinion" {
  const json = extractJson(r.stdout);
  if (!json) return "no-opinion";
  const d = json.decision;
  if (d !== "end" && d !== "retry") return "no-opinion";
  return {
    decision: d,
    ...(typeof json.delayMs === "number" && Number.isFinite(json.delayMs) && json.delayMs >= 0
      ? { delayMs: json.delayMs }
      : {}),
    ...(typeof json.reason === "string" ? { reason: json.reason } : {}),
  };
}

/** Execute the TurnError adjudication chain for one failed provider attempt.
 * The kernel's own recovery decision is the baseline entering the chain —
 * unlike the permission chain there is no neutral baseline, because the turn
 * must either retry or end. Monotonicity: `end` is the strict direction.
 * Once a hook-made end survives a tier boundary, lower tiers do not even
 * run; the kernel baseline end does NOT arm the floor (overriding it is the
 * face's purpose), only hook adjudications do. Delays are monotone upward:
 * a hook naming a shorter delay than the running one is clamped. */
export async function runTurnErrorChain(
  ctx: HookEventContext,
  entries: readonly HookEntry[],
  input: TurnErrorHookInput,
): Promise<TurnErrorChainResult> {
  const warnings: string[] = [];
  const warn = (message: string): void => {
    warnings.push(message);
    ctx.runner.onWarning?.(message);
  };
  const rewrites: string[] = [];
  const tierOrder: HookTier[] = ["managed", "user", "builtin"];
  const sorted = [...entries].sort(
    (a, b) => tierOrder.indexOf(effectiveHookTier(a)) - tierOrder.indexOf(effectiveHookTier(b)),
  );
  let running: "end" | "retry" = input.kernelDecision;
  let runningDelay = input.kernelDelayMs;
  let reason: string | undefined;
  let decidedBy: string | undefined;
  let endFloor = false;
  let hookMadeEnd = false;
  let lastTier: HookTier | null = null;
  const deadline = Date.now() + ADJUDICATION_CHAIN_BUDGET_MS;
  const baseline = (): TurnErrorChainResult => ({
    decision: input.kernelDecision,
    delayMs: input.kernelDelayMs,
    overridden: false,
    warnings,
    rewrites,
  });

  for (const h of sorted) {
    const tier = effectiveHookTier(h);
    if (lastTier !== null && tier !== lastTier && running === "end" && hookMadeEnd) endFloor = true;
    if (endFloor && tier !== lastTier) {
      rewrites.push(`${tier}-tier hooks skipped: a higher-tier end is final`);
      break;
    }
    lastTier = tier;
    if (Date.now() > deadline) {
      warn(
        `TurnError chain exceeded its ${ADJUDICATION_CHAIN_BUDGET_MS}ms budget; ` +
          `remaining hooks skipped, falling back to the kernel decision`,
      );
      return baseline();
    }
    const r = await ctx.runner.runHook(h, {
      event: input.event,
      failureKind: input.failureKind,
      error: input.error,
      attempt: input.attempt,
      turnRetries: input.turnRetries,
      kernelDecision: input.kernelDecision,
      kernelDelayMs: input.kernelDelayMs,
      cwd: input.cwd,
    } as unknown as Record<string, unknown>);
    const label = hookLabel(h);
    if (r.timedOut || r.untrusted === true || (r.code !== null && r.code !== 0 && r.code !== 2)) {
      const failure = r.timedOut ? "timed out" : r.untrusted === true ? "not trusted" : `exited ${r.code}`;
      if (h.mode !== "observer" && h.failClosed === true) {
        const why = `TurnError hook "${label}" ${failure} (failClosed)`;
        warn(why);
        // End is the fail-safe direction for this face: a dead gate must
        // never silently sustain retries it exists to adjudicate.
        return {
          decision: "end",
          delayMs: runningDelay,
          reason: why,
          decidedBy: label,
          overridden: input.kernelDecision !== "end",
          warnings,
          rewrites,
        };
      }
      warn(`TurnError hook "${label}" ${failure}`);
      continue;
    }
    const output = parseTurnErrorOutput(r);
    if (output === null || output === "no-opinion") continue;
    if (output.delayMs !== undefined && output.delayMs < runningDelay) {
      rewrites.push(`${label} delay ${output.delayMs}ms clamped up to the running ${runningDelay}ms`);
    } else if (output.delayMs !== undefined) {
      runningDelay = output.delayMs;
    }
    if (output.decision !== running) {
      rewrites.push(`${label} turned the decision ${running} -> ${output.decision}`);
    }
    running = output.decision;
    if (running === "end") hookMadeEnd = true;
    reason = output.reason;
    decidedBy = label;
  }
  return {
    decision: running,
    delayMs: runningDelay,
    ...(reason !== undefined ? { reason } : {}),
    ...(decidedBy !== undefined ? { decidedBy } : {}),
    overridden: running !== input.kernelDecision || runningDelay !== input.kernelDelayMs,
    warnings,
    rewrites,
  };
}

// Session usage accounting: derives durable token and cost totals from the
// append-only usage rows instead of maintaining a parallel in-memory counter.
// Rollup rows carry the delegated execution identity, so the same projection
// yields both the session total and the per-sub-agent breakdown.

import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import type { Event, UsageAttribution } from "@codepilot/contracts/events.js";
import { estimateCostUSD } from "./tokens.js";

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUSD?: number | undefined;
}

export interface SubagentUsageRow {
  parentToolCallId?: string | undefined;
  subagentSessionId?: string | undefined;
  agentType?: string | undefined;
  model?: string | undefined;
  teamRole?: string | undefined;
  teamMember?: string | undefined;
  usage: UsageTotals;
  events: number;
}

export interface SessionUsageSummary extends UsageTotals {
  direct: UsageTotals;
  subagents: UsageTotals;
  subagentRows: SubagentUsageRow[];
  /** Number of usage rows whose model is not priced and whose provider did
   * not report costUSD. When nonzero, costUSD is the priced lower bound. */
  unpricedEvents: number;
  /** Live tree-shared cost pool state when subagentTreeMaxCostUSD is
   * configured. Unlike the event-derived totals above, this is the
   * enforcement ledger itself: it already counts mid-flight spend of runs
   * that have not rolled up yet. */
  treeBudget?: { budgetUsd: number; usd: number; exceeded: boolean } | undefined;
}

function emptyTotals(): UsageTotals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function addUsage(total: UsageTotals, usage: UsageInfo): void {
  total.input += usage.input ?? 0;
  total.output += usage.output ?? 0;
  total.cacheRead += usage.cacheRead ?? 0;
  total.cacheWrite += usage.cacheWrite ?? 0;
}

function addCost(total: UsageTotals, costUSD: number | undefined): void {
  if (costUSD === undefined) return;
  total.costUSD = (total.costUSD ?? 0) + costUSD;
}

function eventCostUSD(e: Extract<Event, { type: "usage" }>, fallbackModel: string | undefined): number | undefined {
  return e.usage.costUSD ?? estimateCostUSD(e.attribution?.model ?? e.model ?? fallbackModel, e.usage);
}

/** Completion-time accounting for an adopted detached child: the dispatching
 * turn's continuation died with the pre-restart process, so the adoption path
 * is the only place the run's spend can enter the stream. Persisting the
 * rollup keeps rebuild-from-stream seeding exact across further restarts;
 * feeding the live pool restores enforcement in the adopting session now.
 * Exactly-once rides the delivered marker in the scan — never a second channel. */
/** Narrow structural port for the tree-cost ledger — the concrete ledger is
 * owned by the subagent package, but accounting only needs these members. */
export interface TreeCostLedgerPort {
  track(usd: number): void;
  readonly budgetUsd: number;
  readonly usd: number;
  readonly exceeded: boolean;
}

export interface AdoptedUsageHost {
  persistEvent(e: Event): unknown;
  treeCostLedger?: TreeCostLedgerPort | undefined;
}

export function recordAdoptedUsage(
  host: AdoptedUsageHost,
  info: {
    sessionId: string;
    usage: UsageInfo;
    model?: string | undefined;
  },
): void {
  const event = {
    type: "usage",
    usage: info.usage,
    rollup: true,
    attribution: { kind: "subagent", subagentSessionId: info.sessionId },
    ...(info.model ? { model: info.model } : {}),
    ts: Date.now(),
  } as Extract<Event, { type: "usage" }>;
  void host.persistEvent(event as Event);
  const usd = eventCostUSD(event, info.model) ?? 0;
  if (usd > 0) host.treeCostLedger?.track(usd);
}

/** Seed the in-memory tree-cost ledger from mirrored history after a restart.
 * Without this the configured tree budget silently resets to zero on resume. */
export function seedTreeCostLedger(events: readonly Event[], fallbackModel: string | undefined, ledger: TreeCostLedgerPort | undefined): void {
  if (!ledger) return;
  const prior = foldSubagentTreeSpendUSD(events, fallbackModel);
  if (prior > 0) ledger.track(prior);
}

/** Dollars already spent by sub-agents in this session's event history. The
 * tree-cost ledger is in-memory: after a daemon restart and session resume it
 * would otherwise restart at zero and the shared budget would silently reset.
 * Seeding folds every usage event carrying sub-agent attribution — completed
 * rollups land in the stream at completion, so rebuilt enforcement converges
 * on the same total the live ledger held before the restart. Runs interrupted
 * mid-flight never rolled up and are uncounted (under-count direction only). */
export function foldSubagentTreeSpendUSD(events: readonly Event[], fallbackModel: string | undefined): number {
  let usd = 0;
  for (const e of events) {
    if (e.type !== "usage") continue;
    if (e.attribution?.kind !== "subagent") continue;
    usd += eventCostUSD(e as Extract<Event, { type: "usage" }>, fallbackModel) ?? 0;
  }
  return usd;
}

export function summarizeSessionUsageWithTreeBudget(
  events: readonly Event[],
  fallbackModel: string | undefined,
  treeCostLedger: TreeCostLedgerPort | undefined,
): SessionUsageSummary {
  const summary = summarizeSessionUsage(events, fallbackModel);
  return treeCostLedger
    ? {
        ...summary,
        treeBudget: {
          budgetUsd: treeCostLedger.budgetUsd,
          usd: treeCostLedger.usd,
          exceeded: treeCostLedger.exceeded,
        },
      }
    : summary;
}

function attributionKey(a: UsageAttribution): string {
  return [a.parentToolCallId ?? "", a.subagentSessionId ?? "", a.agentType ?? "", a.model ?? "", a.teamRole ?? "", a.teamMember ?? ""].join("\u0000");
}

/** Sum top-level usage rows. Child rows nested inside `subagent` progress
 * wrappers are deliberately excluded: their terminal rollup is the parent
 * session's authoritative copy, and counting both would double-bill. */
export function summarizeSessionUsage(events: readonly Event[], fallbackModel: string | undefined): SessionUsageSummary {
  const total = emptyTotals();
  const direct = emptyTotals();
  const subagents = emptyTotals();
  const rows = new Map<string, SubagentUsageRow>();
  let unpricedEvents = 0;
  let usageEvents = 0;

  for (const e of events) {
    if (e.type !== "usage") continue;
    usageEvents += 1;
    const cost = eventCostUSD(e, fallbackModel);
    if (cost === undefined) unpricedEvents += 1;
    addUsage(total, e.usage);
    addCost(total, cost);

    const attribution = e.attribution?.kind === "subagent" ? e.attribution : undefined;
    if (!attribution) {
      addUsage(direct, e.usage);
      addCost(direct, cost);
      continue;
    }

    addUsage(subagents, e.usage);
    addCost(subagents, cost);
    const key = attributionKey(attribution);
    let row = rows.get(key);
    if (!row) {
      row = {
        ...(attribution.parentToolCallId ? { parentToolCallId: attribution.parentToolCallId } : {}),
        ...(attribution.subagentSessionId ? { subagentSessionId: attribution.subagentSessionId } : {}),
        ...(attribution.agentType ? { agentType: attribution.agentType } : {}),
        ...(attribution.model ? { model: attribution.model } : {}),
        ...(attribution.teamRole ? { teamRole: attribution.teamRole } : {}),
        ...(attribution.teamMember ? { teamMember: attribution.teamMember } : {}),
        usage: emptyTotals(),
        events: 0,
      };
      rows.set(key, row);
    }
    addUsage(row.usage, e.usage);
    addCost(row.usage, cost);
    row.events += 1;
  }

  if (usageEvents === 0) {
    const emptyCost = estimateCostUSD(fallbackModel, { input: 0, output: 0 });
    if (emptyCost !== undefined) total.costUSD = emptyCost;
  }

  return {
    ...total,
    direct,
    subagents,
    subagentRows: [...rows.values()],
    unpricedEvents,
  };
}

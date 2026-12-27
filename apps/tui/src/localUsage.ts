// Event-derived usage projection for the remote-session mirror. Mirrors the
// server's accounting shape so the TUI can render totals synchronously without
// reaching into engine internals; the authoritative /cost read still comes
// from `session/introspection/usage`.
import type { Event, SessionUsageSummary, UsageInfo } from "@codepilot/core";
import { lookupModelCost } from "@codepilot/providers/modelCosts.js";

interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUSD?: number | undefined;
}

interface SubagentUsageRow {
  parentToolCallId?: string | undefined;
  subagentSessionId?: string | undefined;
  agentType?: string | undefined;
  model?: string | undefined;
  teamRole?: string | undefined;
  teamMember?: string | undefined;
  usage: UsageTotals;
  events: number;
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

function estimateCostUSD(
  model: string | undefined,
  usage: { input?: number | undefined; output?: number | undefined; cacheRead?: number | undefined; cacheWrite?: number | undefined },
): number | undefined {
  const entry = lookupModelCost((model ?? "").toLowerCase().trim());
  if (!entry) return undefined;
  const promptTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  const threshold = entry.longContextThreshold ?? 200_000;
  const tier = entry.longContext && promptTokens > threshold ? entry.longContext : entry;
  const { input, output, cacheRead } = tier;
  const cacheWrite = tier.cacheWrite ?? input * 1.25;
  const m = 1_000_000;
  return (
    ((usage.input ?? 0) / m) * input +
    ((usage.output ?? 0) / m) * output +
    ((usage.cacheRead ?? 0) / m) * (cacheRead ?? input * 0.1) +
    ((usage.cacheWrite ?? 0) / m) * cacheWrite
  );
}

function eventCostUSD(e: Extract<Event, { type: "usage" }>, fallbackModel: string | undefined): number | undefined {
  return e.usage.costUSD ?? estimateCostUSD(e.attribution?.model ?? e.model ?? fallbackModel, e.usage);
}

function attributionKey(a: NonNullable<Extract<Event, { type: "usage" }>["attribution"]>): string {
  return [a.parentToolCallId ?? "", a.subagentSessionId ?? "", a.agentType ?? "", a.model ?? "", a.teamRole ?? "", a.teamMember ?? ""].join("\u0000");
}

export function summarizeLocalUsage(events: readonly Event[], fallbackModel: string | undefined): SessionUsageSummary {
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
    const key = attributionKey(e.attribution!);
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

// Sub-agent usage accounting: sum per-turn usage events from an adopted
// transcript, falling back to pricing-table estimation when the provider
// does not report costUSD.

import type { Event, UsageInfo } from "../types.js";
import { estimateCostUSD } from "../compaction/tokens.js";

/** Sum usage events from a sub-agent transcript (adopted attempt only).
 * Falls back to pricing-table estimation when provider usage events omit `costUSD`. */
export function sumUsageFromEvents(events: Event[], model?: string): UsageInfo {
  let usage: UsageInfo = { input: 0, output: 0 };
  for (const e of events) {
    if (e.type !== "usage") continue;
    usage = {
      input: usage.input + e.usage.input,
      output: usage.output + e.usage.output,
      cacheRead: sumOptional(usage.cacheRead, e.usage.cacheRead),
      cacheWrite: sumOptional(usage.cacheWrite, e.usage.cacheWrite),
      costUSD: sumOptional(usage.costUSD, e.usage.costUSD),
    };
  }
  if (usage.costUSD === undefined && model && (usage.input > 0 || usage.output > 0)) {
    const estimated = estimateCostUSD(model, usage);
    if (estimated !== undefined) usage = { ...usage, costUSD: estimated };
  }
  return usage;
}

function sumOptional(a?: number, b?: number): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + (b ?? 0);
}

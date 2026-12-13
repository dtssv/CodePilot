// Sub-agent usage accounting: sum per-turn usage events from an adopted
// transcript, falling back to pricing-table estimation when the provider
// does not report costUSD.

import type { UsageInfo } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import { estimateCostUSD } from "@codepilot/context/tokens.js";

/** Sum usage events from a sub-agent transcript (adopted attempt only).
 * Falls back to pricing-table estimation when provider usage events omit `costUSD`. */
export function sumUsageFromEvents(events: Event[], model?: string): UsageInfo {
  let usage: UsageInfo = { input: 0, output: 0 };
  for (const e of events) {
    if (e.type !== "usage") continue;
    const costUSD = e.usage.costUSD ?? estimateCostUSD(e.model ?? model, e.usage);
    usage = {
      input: usage.input + e.usage.input,
      output: usage.output + e.usage.output,
      cacheRead: sumOptional(usage.cacheRead, e.usage.cacheRead),
      cacheWrite: sumOptional(usage.cacheWrite, e.usage.cacheWrite),
      costUSD: sumOptional(usage.costUSD, costUSD),
    };
  }
  return usage;
}

function sumOptional(a?: number, b?: number): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + (b ?? 0);
}

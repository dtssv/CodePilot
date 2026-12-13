// Turn-boundary steering drain: user steers enter the transcript; system notices stay contextual.

import { randomUUID } from "node:crypto";
import type { Event } from "@codepilot/contracts/events.js";
import type { AgentDeps } from "@codepilot/agentkernel/types.js";

interface DrainedTurnSteering {
  /** System notices to render in this turn's runtime_context. */
  notices: string[];
  /** Durable notice ids that must be acknowledged by the next successful request. */
  durableSystemNoticeIds: string[];
}

export async function drainTurnSteering(
  deps: Pick<AgentDeps, "drainSteering" | "confirmSteeringConsumed" | "releaseSteeringClaims">,
  emit: (event: Event) => Promise<void>,
): Promise<DrainedTurnSteering> {
  const systemSteerNotices: string[] = [];
  const durableSystemNoticeIds: string[] = [];
  const empty = { notices: systemSteerNotices, durableSystemNoticeIds };
  if (!deps.drainSteering) return empty;
  const steered = deps.drainSteering({ scope: "steer" });
  for (const item of steered) {
    if (item.source === "system") {
      systemSteerNotices.push(item.text);
      if (item.durable === true && item.id) durableSystemNoticeIds.push(item.id);
      continue;
    }
    try {
      await emit({
        type: "message",
        id: `msg_${randomUUID()}`,
        role: "user",
        content: [{ type: "text", text: item.text }],
        steer: true,
        ...(item.id ? { inboxItemId: item.id } : {}),
        ...(item.images?.length ? { images: item.images } : {}),
        ...(item.savedFiles?.length ? { files: item.savedFiles } : {}),
      });
    } catch (err) {
      if (item.id) deps.releaseSteeringClaims?.([item.id]);
      throw err;
    }
    if (item.id) deps.confirmSteeringConsumed?.([item.id]);
  }
  return { notices: systemSteerNotices, durableSystemNoticeIds };
}

// Session-side token estimates that mirror the request-wide media budget.
// Media that boundProviderMedia will replace with text notes must not keep
// pressing the compaction trigger or inflating the context gauge.

import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { MediaBounds, MediaLimitKind } from "@codepilot/contracts/provider.js";
import { estimateEventTokens } from "@codepilot/context/compaction.js";
import { capabilitiesForModel, estimateTokens, mediaTokenEstimate } from "@codepilot/context/tokens.js";
import { droppedMediaIndices, mediaKindForMime, type MediaPreflightPolicy } from "@codepilot/agentloop/mediaLimit.js";
import { reasoningReplayPolicyForHost } from "./reasoningPolicy.js";

interface AccountingHost {
  config: Parameters<typeof reasoningReplayPolicyForHost>[0]["config"];
  model: string;
  providerOverride?: Parameters<typeof reasoningReplayPolicyForHost>[0]["providerOverride"];
  mediaBounds?: (() => MediaBounds | undefined) | undefined;
}

interface MediaTokenEntry {
  kind: MediaLimitKind;
  bytes: number;
  tokens: number;
}

function collectEventMedia(events: readonly Event[]): MediaTokenEntry[] {
  const entries: MediaTokenEntry[] = [];
  for (const event of events) {
    if (event.type !== "message" && event.type !== "tool_result") continue;
    const images = (event as { images?: readonly { mediaType?: string; base64?: string; displayOnly?: boolean }[] }).images;
    if (!images) continue;
    for (const image of images) {
      if (image.displayOnly) continue;
      const mediaType = image.mediaType ?? "image/png";
      const base64 = image.base64 ?? "";
      const kind = mediaKindForMime(mediaType) ?? "image";
      entries.push({
        kind,
        bytes: base64.length,
        tokens: mediaTokenEstimate(mediaType, base64),
      });
    }
  }
  return entries;
}

/** Token estimate for the transcript excluding media blocks that the request
 * budget would drop. Pass `bounds` directly when the caller already resolved
 * learned caps for the route. */
export function mediaTokenSaving(
  events: readonly Event[],
  bounds: MediaBounds | undefined,
): number {
  const entries = collectEventMedia(events);
  if (entries.length === 0) return 0;
  const dropped = droppedMediaIndices(entries, bounds);
  if (dropped.size === 0) return 0;
  let saving = 0;
  for (const index of dropped) saving += entries[index]!.tokens;
  return saving;
}

export function mediaTokenSavingForHost(host: AccountingHost, events: readonly Event[]): number {
  return mediaTokenSaving(events, host.mediaBounds?.());
}

/** Preflight policy for a compaction/summary wire built for `model` on
 * `providerName`: the same declared-modalities gate the primary send view uses. */
export function mediaPreflightPolicyForHost(
  host: { config: import("@codepilot/contracts/config.js").CodepilotConfig },
  model: string,
  providerName?: string,
): MediaPreflightPolicy {
  const caps = capabilitiesForModel(host.config as Parameters<typeof capabilitiesForModel>[0], model);
  return {
    ...(caps?.modalities ? { modalities: caps.modalities } : {}),
    ...(providerName ? { provider: providerName } : {}),
  };
}

/** Event-log estimate adjusted for request-wide media bounding. */
export function estimateBoundedEventTokens(host: AccountingHost, events: readonly Event[]): number {
  const replay = reasoningReplayPolicyForHost(host);
  const raw = estimateEventTokens(events, estimateTokens, replay);
  const saving = mediaTokenSavingForHost(host, events);
  return saving > 0 ? Math.max(0, raw - saving) : raw;
}

/** Provider-message estimate helper retained for callers that already built
 * the bounded send view. */
export function estimateBoundedProviderMessages(
  messages: readonly ProviderMessage[],
  estimate: (text: string) => number = estimateTokens,
): number {
  let total = 0;
  for (const message of messages) {
    total += 4;
    for (const block of message.content) {
      if (block.type === "text") total += estimate(block.text);
      else if (block.type === "reasoning") total += estimate(block.text) + (block.signature ? estimate(block.signature) : 0);
      else if (block.type === "image" || block.type === "document" || block.type === "audio") total += 1_600;
      else total += estimate(JSON.stringify(block));
    }
  }
  return total;
}

// Provider-native compaction window accounting. The opaque window replaces a
// leading slice of the provider messages on the wire; every session-side token
// estimate must subtract that covered slice and add the opaque items, or the
// local transcript log keeps driving compaction after a native rewrite.

import { buildProviderMessages } from "@codepilot/agentloop/agentMessages.js";
import type { ChatProvider, ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { Event } from "@codepilot/contracts/events.js";
import { estimateObjectTokens, estimateTokens } from "@codepilot/context/tokens.js";
import type { CompactionState } from "./compactionState.js";
import { nativeCompactionIdentity, type NativeCompactionWindow } from "./nativeCompaction.js";
import { resolveCompactionProvenance } from "./compaction/provenance.js";
import { reasoningReplayPolicyForHost } from "./reasoningPolicy.js";
import { estimateBoundedEventTokens, mediaPreflightPolicyForHost } from "./mediaAccounting.js";

export interface NativeAccountingHost {
  events: readonly Event[];
  config: CodepilotConfig;
  model: string;
  providerOverride?: ChatProvider | undefined;
  compactionState: CompactionState;
  mediaBounds?: (() => import("@codepilot/contracts/provider.js").MediaBounds | undefined) | undefined;
}

export interface NativeWindowMeasurement {
  window: NativeCompactionWindow;
  totalMessages: number;
  coveredMessages: number;
  coveredTokens: number;
  itemsTokens: number;
  remainingTokens: number;
  /** Estimated provider-message tokens of the next wire input: uncovered tail
   * plus the opaque replacement window. */
  effectiveTokens: number;
}

/** Estimate provider-message tokens using the same per-block pricing as the
 * routing/context-report layer (media blocks price flat, not by base64). */
export function estimateProviderMessages(messages: readonly ProviderMessage[], estimate: (text: string) => number): number {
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

export function activeNativeWindow(host: {
  config: CodepilotConfig;
  model: string;
  providerOverride?: ChatProvider | undefined;
  compactionState: CompactionState;
}): NativeCompactionWindow | undefined {
  if (host.config.nativeCompaction !== true) return undefined;
  const window = host.compactionState.nativeWindow();
  if (!window) return undefined;
  const identity = nativeCompactionIdentity({
    config: host.config,
    model: host.model,
    providerOverride: host.providerOverride,
  });
  return window.identity === identity ? window : undefined;
}

interface MeasurementCacheEntry {
  eventsRef: readonly Event[];
  eventsLen: number;
  lastEvent: Event | undefined;
  windowRef: NativeCompactionWindow;
  model: string;
  configRef: CodepilotConfig;
  providerOverride: ChatProvider | undefined;
  mediaBoundsKey: string;
  measurement: NativeWindowMeasurement;
}

const measurementCache = new WeakMap<object, MeasurementCacheEntry>();

function cacheMatches(
  entry: MeasurementCacheEntry,
  host: NativeAccountingHost,
  window: NativeCompactionWindow,
): boolean {
  const events = host.events;
  return (
    entry.eventsRef === events &&
    entry.eventsLen === events.length &&
    entry.lastEvent === events[events.length - 1] &&
    entry.windowRef === window &&
    entry.model === host.model &&
    entry.configRef === host.config &&
    entry.providerOverride === host.providerOverride
  );
}

/** Measure the active opaque window against the rebuilt provider messages.
 * Cached per host until the event log, config/model, or window changes. */
export function measureNativeWindow(host: NativeAccountingHost): NativeWindowMeasurement | undefined {
  const window = activeNativeWindow(host);
  if (!window) return undefined;
  const cached = measurementCache.get(host);
  const mediaBoundsKey = JSON.stringify(host.mediaBounds?.() ?? null);
  if (cached && cacheMatches(cached, host, window) && cached.mediaBoundsKey === mediaBoundsKey) return cached.measurement;
  const replay = reasoningReplayPolicyForHost(host);
  const provenance = resolveCompactionProvenance({ config: host.config, model: host.model });
  const baseMessages = buildProviderMessages(host.events, [], "", undefined, {
    ...provenance,
    reasoningReplay: replay,
    mediaPolicy: mediaPreflightPolicyForHost(host, provenance.model, provenance.provider ?? host.providerOverride?.name ?? host.config.provider),
    ...(host.mediaBounds?.() ? { mediaBounds: host.mediaBounds() } : {}),
  });
  const covered = Math.max(0, Math.min(window.coversMessages, baseMessages.length));
  const coveredTokens = estimateProviderMessages(baseMessages.slice(0, covered), estimateTokens);
  const remainingTokens = estimateProviderMessages(baseMessages.slice(covered), estimateTokens);
  const itemsTokens = estimateObjectTokens(window.items);
  const measurement: NativeWindowMeasurement = {
    window,
    totalMessages: baseMessages.length,
    coveredMessages: covered,
    coveredTokens,
    itemsTokens,
    remainingTokens,
    effectiveTokens: remainingTokens + itemsTokens,
  };
  measurementCache.set(host, {
    eventsRef: host.events,
    eventsLen: host.events.length,
    lastEvent: host.events[host.events.length - 1],
    windowRef: window,
    model: host.model,
    configRef: host.config,
    providerOverride: host.providerOverride,
    mediaBoundsKey,
    measurement,
  });
  return measurement;
}

/** Transcript-side token estimate that reflects the active wire: the local
 * event estimate normally, or the uncovered provider tail plus the opaque
 * window items once a native window exists. */
export function effectiveTranscriptTokens(host: NativeAccountingHost): number {
  const measured = measureNativeWindow(host);
  if (measured) return measured.effectiveTokens;
  return estimateBoundedEventTokens(host, host.events);
}

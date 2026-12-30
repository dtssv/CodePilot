// Explicit provider-native compaction execution: builds the current wire
// view, calls the provider's compact endpoint, validates the replacement
// window, persists the opaque state, and emits diagnostics.

import { buildProviderMessages } from "@codepilot/agentloop/agentMessages.js";
import { estimateProviderInputTokens } from "@codepilot/agentloop/inputFit.js";
import { buildProviderToolDefs, decideLazyMcp } from "@codepilot/agentloop/toolSelection.js";
import { splitCachedSystemPrompt } from "@codepilot/context/compaction.js";
import { capabilitiesForModel, lookupContextWindow } from "@codepilot/context/tokens.js";
import type {
  ChatProvider,
  CompactContextResult,
  ProviderMessage,
  ProviderToolDef,
  StreamChatOptions,
} from "@codepilot/contracts/chatProvider.js";
import type { CompactionDiagnosticTrigger } from "@codepilot/contracts/events.js";
import { isUnsupportedNativeCompactionEndpointError } from "@codepilot/contracts/provider.js";
import { resolveDeferredWire } from "@codepilot/kernel/wirePolicy.js";
import { classifyProviderError } from "@codepilot/providers/failure.js";
import { lookupModelReasoning, wireForEntry } from "@codepilot/providers/modelReasoning.js";
import { emitCompactionDiagnostic } from "../compactionDiagnostics.js";
import {
  currentNativeCompactionWindow,
  nativeCompactionIdentity,
  nativeCompactionMechanisms,
  nativeCompactionWindowEvent,
  type NativeCompactionWindow,
} from "../nativeCompaction.js";
import { effectiveTranscriptTokens } from "../nativeAccounting.js";
import { mediaPreflightPolicyForHost } from "../mediaAccounting.js";
import { recordAuxiliaryUsage } from "../auxiliaryUsage.js";
import { prepareCall } from "../sessionUtils.js";
import { reasoningReplayPolicyForHost } from "../reasoningPolicy.js";
import { resolveCompactionProvenance } from "./provenance.js";
import { eventSequenceHash } from "./keys.js";

/** Common host surface shared by the session routing host and compaction
 * host slices; both runtime objects satisfy it. */
export interface NativeCompactionHost {
  id: string;
  disposed: boolean;
  model: string;
  mode: import("@codepilot/contracts/modes.js").AgentMode;
  config: import("@codepilot/contracts/config.js").CodepilotConfig;
  events: readonly import("@codepilot/contracts/events.js").Event[];
  providerOverride?: ChatProvider | undefined;
  hooks: import("@codepilot/hooks/hooks.js").HookEngine;
  toolRegistry: import("@codepilot/kernel/types.js").ToolRegistry;
  systemPromptCache: {
    staticPrefix: string;
    stableContext?: string | undefined;
    full: string;
  } | null;
  advertisedToolNames: ReadonlySet<string>;
  activatedToolNames: ReadonlySet<string>;
  compactionState: import("../compactionState.js").CompactionState;
  usageState: import("../usageState.js").UsageState;
  appendEvent(event: import("@codepilot/contracts/events.js").Event): void;
  notify(event: import("@codepilot/contracts/events.js").Event): void;
  persistEvent?(event: import("@codepilot/contracts/events.js").Event): Promise<void>;
  clearMediaLimits?: (() => void) | undefined;
  /** Learned media bounds for the active route, when any were recorded. */
  mediaBounds?: (() => import("@codepilot/contracts/provider.js").MediaBounds | undefined) | undefined;
}

interface PrimaryProviderResolution {
  provider: ChatProvider;
  model: string;
  reasoningEffort?: NativeCompactionHost["config"]["reasoningEffort"] | undefined;
  reasoningWire?: import("@codepilot/contracts/modelReasoning.js").ReasoningWire | undefined;
  contextWindow?: number | undefined;
}

function resolvePrimaryProvider(host: NativeCompactionHost): PrimaryProviderResolution | undefined {
  if (host.providerOverride) {
    return {
      provider: host.providerOverride,
      model: host.model,
      reasoningEffort: host.config.reasoningEffort,
    };
  }
  try {
    const call = prepareCall(host.config, "primary", {
      resolveReasoningWire: (wireModel) => wireForEntry(lookupModelReasoning(wireModel)),
    });
    return {
      provider: call.adapter,
      model: call.wireModel,
      reasoningEffort: call.defaults.reasoningEffort ?? host.config.reasoningEffort,
      ...(call.defaults.reasoningWire !== undefined ? { reasoningWire: call.defaults.reasoningWire } : {}),
      ...(call.contextWindow !== undefined ? { contextWindow: call.contextWindow } : {}),
    };
  } catch {
    return undefined;
  }
}

/** True when native compaction is selected and the active adapter implements
 * an explicit compaction endpoint. */
export function nativeCompactionRunnable(host: NativeCompactionHost): boolean {
  if (!nativeCompactionMechanisms(host).endpoint) return false;
  const resolved = resolvePrimaryProvider(host);
  return typeof resolved?.provider.compactContext === "function";
}

interface NativeViewSnapshot {
  provider: ChatProvider;
  model: string;
  messages: ProviderMessage[];
  tools: ProviderToolDef[];
  systemPrompt?: string | undefined;
  systemPromptBlocks?: string[] | undefined;
  reasoningEffort?: NativeCompactionHost["config"]["reasoningEffort"] | undefined;
  reasoningWire?: import("@codepilot/contracts/modelReasoning.js").ReasoningWire | undefined;
  contextWindow: number;
  identity: string;
  eventCount: number;
  sequenceHash: string;
  previousWindow: NativeCompactionWindow | undefined;
}

function buildNativeView(host: NativeCompactionHost): NativeViewSnapshot | undefined {
  if (!nativeCompactionRunnable(host)) return undefined;
  const resolved = resolvePrimaryProvider(host);
  if (!resolved) return undefined;
  const identity = nativeCompactionIdentity({
    config: host.config,
    model: host.model,
    providerOverride: host.providerOverride,
  });
  const previousWindow = currentNativeCompactionWindow(host.compactionState, identity);
  const provenance = resolveCompactionProvenance({
    config: host.config,
    model: host.model,
    provider: resolved.provider,
  });
  const mediaBounds = host.mediaBounds?.();
  const mediaPolicy = mediaPreflightPolicyForHost(host, provenance.model, provenance.provider ?? resolved.provider.name);
  const messages = buildProviderMessages(host.events, [], "", undefined, {
    model: provenance.model,
    ...(provenance.provider ? { provider: provenance.provider } : {}),
    ...(provenance.endpoint ? { endpoint: provenance.endpoint } : {}),
    reasoningReplay: reasoningReplayPolicyForHost(host),
    mediaPolicy,
    ...(mediaBounds ? { mediaBounds } : {}),
  });
  const lazyMcp = decideLazyMcp(
    host.toolRegistry.all().filter((t) => t.source === "mcp").length,
    host.config.mcpToolDiscovery,
    host.config.mcpLazyThreshold,
  );
  const tools = buildProviderToolDefs(host.toolRegistry, host.mode, {
    lazyMcp,
    model: resolved.model,
    toolExposure: host.config.toolExposure,
    editTool: host.config.editTool,
    previouslyAdvertised: host.advertisedToolNames,
    activatedToolNames: host.activatedToolNames,
    deferredWire: resolveDeferredWire(host.config),
  });
  const cachedSystem = splitCachedSystemPrompt(host.systemPromptCache);
  const capabilities = capabilitiesForModel(host.config, host.model);
  const configuredWindow =
    typeof host.config.contextWindow === "number" && host.config.contextWindow > 0 ? host.config.contextWindow : undefined;
  const contextWindow =
    configuredWindow ??
    resolved.contextWindow ??
    capabilities?.contextWindow ??
    lookupContextWindow(host.model, undefined, capabilities).contextWindow;
  return {
    provider: resolved.provider,
    model: resolved.model,
    messages,
    tools,
    ...(cachedSystem.systemPrompt !== undefined ? { systemPrompt: cachedSystem.systemPrompt } : {}),
    ...(cachedSystem.systemPromptBlocks !== undefined ? { systemPromptBlocks: cachedSystem.systemPromptBlocks } : {}),
    ...(resolved.reasoningEffort !== undefined ? { reasoningEffort: resolved.reasoningEffort } : {}),
    ...(resolved.reasoningWire !== undefined ? { reasoningWire: resolved.reasoningWire } : {}),
    contextWindow,
    identity,
    eventCount: host.events.length,
    sequenceHash: eventSequenceHash(host.events),
    previousWindow,
  };
}

interface CompactTrimLevel {
  textChars: number;
  toolResultChars: number;
  toolInputChars: number;
  keepRecentMessages: number;
  keepMediaInRecent: boolean;
}

/** Progressive pre-trim levels for oversized native compaction requests. Only
 * the provider-side wire copy is rewritten; the local transcript stays intact
 * and coverage remains in base-message count because no message is dropped. */
const COMPACT_TRIM_LEVELS: readonly CompactTrimLevel[] = [
  // Prefer trimming old tool outputs and media before touching message text
  // or tool-call inputs; only the final level becomes broadly aggressive.
  { textChars: 1_000_000, toolResultChars: 12_000, toolInputChars: 1_000_000, keepRecentMessages: 6, keepMediaInRecent: true },
  { textChars: 12_000, toolResultChars: 4_000, toolInputChars: 8_000, keepRecentMessages: 3, keepMediaInRecent: true },
  { textChars: 1_200, toolResultChars: 1_000, toolInputChars: 500, keepRecentMessages: 0, keepMediaInRecent: false },
];

const RECENT_CAP_MULTIPLIER = 4;

function truncateForCompaction(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = `\n\n[... ${(text.length - maxChars).toLocaleString()} chars trimmed for native compaction ...]\n\n`;
  const usable = Math.max(0, maxChars - marker.length);
  const head = Math.max(0, Math.floor(usable * 0.6));
  const tail = Math.max(0, usable - head);
  return `${text.slice(0, head)}${marker}${tail > 0 ? text.slice(text.length - tail) : ""}`;
}

function trimProviderMessages(
  messages: readonly ProviderMessage[],
  level: CompactTrimLevel,
  coveredByPrefix: number,
): ProviderMessage[] {
  const recentStart = messages.length - level.keepRecentMessages;
  return messages.map((message, index) => {
    if (index < coveredByPrefix) return message;
    const recent = index >= recentStart;
    const multiplier = recent ? RECENT_CAP_MULTIPLIER : 1;
    const textCap = level.textChars * multiplier;
    const resultCap = level.toolResultChars * multiplier;
    const inputCap = level.toolInputChars * multiplier;
    let changed = false;
    const content = message.content.map((block) => {
      if (block.type === "text") {
        if (block.text.length <= textCap) return block;
        changed = true;
        return { ...block, text: truncateForCompaction(block.text, textCap) };
      }
      if (block.type === "tool_result") {
        if (block.content.length <= resultCap) return block;
        changed = true;
        return { ...block, content: truncateForCompaction(block.content, resultCap) };
      }
      if (block.type === "tool_use") {
        const serialized = JSON.stringify(block.input ?? {});
        if (serialized.length <= inputCap) return block;
        changed = true;
        return {
          ...block,
          input: { _compaction_trimmed: true, preview: serialized.slice(0, Math.max(0, inputCap - 64)) },
        };
      }
      if (block.type === "image" || block.type === "audio" || block.type === "document") {
        if (recent && level.keepMediaInRecent) return block;
        changed = true;
        return { type: "text" as const, text: `[${block.type} omitted for native compaction]` };
      }
      return block;
    });
    return changed ? { ...message, content } : message;
  });
}

function annotateFailure(err: unknown): Error & { failureKind?: string } {
  const wrapped = err instanceof Error ? err : new Error(String(err));
  const failureKind =
    (wrapped as { failureKind?: string | undefined }).failureKind ?? classifyProviderError(wrapped);
  if (!(wrapped as { failureKind?: string | undefined }).failureKind) {
    (wrapped as { failureKind?: string | undefined }).failureKind = failureKind;
  }
  return wrapped as Error & { failureKind?: string };
}

export interface NativeCompactionRunResult {
  window: NativeCompactionWindow;
  tokensBefore: number;
  tokensAfter: number;
}

/** Execute explicit provider-native compaction. Throws on provider/validation
 * failure without mutating session state; a stale background snapshot returns
 * undefined instead of committing. */
export async function runNativeCompaction(
  host: NativeCompactionHost,
  opts: {
    trigger: CompactionDiagnosticTrigger;
    tokensBefore: number;
    signal?: AbortSignal | undefined;
    hookTrigger?: "manual" | "auto" | undefined;
    /** Background runs tolerate appended tail events but still refuse a
     * concurrently rewritten prefix or replaced native window. */
    background?: boolean | undefined;
  },
): Promise<NativeCompactionRunResult | undefined> {
  const snapshot = buildNativeView(host);
  if (!snapshot) return undefined;
  const { provider, messages, identity } = snapshot;
  if (typeof provider.compactContext !== "function") return undefined;
  const compactContext = provider.compactContext.bind(provider);
  const coveredByPrefix = snapshot.previousWindow
    ? Math.max(0, Math.min(snapshot.previousWindow.coversMessages, messages.length))
    : 0;
  const compactOptions = (wireMessages: ProviderMessage[]) => ({
    model: snapshot.model,
    messages: wireMessages,
    ...(snapshot.systemPrompt !== undefined ? { systemPrompt: snapshot.systemPrompt } : {}),
    ...(snapshot.systemPromptBlocks !== undefined ? { systemPromptBlocks: snapshot.systemPromptBlocks } : {}),
    ...(snapshot.tools.length > 0 ? { tools: snapshot.tools } : {}),
    promptCacheKey: host.id,
    ...(snapshot.reasoningEffort !== undefined ? { reasoningEffort: snapshot.reasoningEffort } : {}),
    ...(snapshot.reasoningWire !== undefined ? { reasoningWire: snapshot.reasoningWire } : {}),
    ...(snapshot.previousWindow
      ? { nativePrefix: { coversMessages: snapshot.previousWindow.coversMessages, items: snapshot.previousWindow.items } }
      : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const estimateRequestTokens = (wireMessages: readonly ProviderMessage[]): number =>
    estimateProviderInputTokens({
      model: snapshot.model,
      messages: wireMessages as ProviderMessage[],
      ...(snapshot.systemPrompt !== undefined ? { systemPrompt: snapshot.systemPrompt } : {}),
      ...(snapshot.systemPromptBlocks !== undefined ? { systemPromptBlocks: snapshot.systemPromptBlocks } : {}),
      ...(snapshot.tools.length > 0 ? { tools: snapshot.tools } : {}),
      ...(snapshot.previousWindow
        ? { nativePrefix: { coversMessages: snapshot.previousWindow.coversMessages, items: snapshot.previousWindow.items } }
        : {}),
    } as StreamChatOptions);

  // Pre-trim the wire copy when the compact request already exceeds the
  // model window; only the request body is rewritten so message coverage and
  // local history stay intact.
  const budget = Math.max(1_024, Math.floor(snapshot.contextWindow * 0.9));
  let wireMessages: ProviderMessage[] = messages;
  let trimLevel = 0;
  if (estimateRequestTokens(wireMessages) > budget) {
    for (let level = 1; level <= COMPACT_TRIM_LEVELS.length; level++) {
      wireMessages = trimProviderMessages(messages, COMPACT_TRIM_LEVELS[level - 1]!, coveredByPrefix);
      trimLevel = level;
      if (estimateRequestTokens(wireMessages) <= budget) break;
    }
  }
  const startedAt = Date.now();
  let result: CompactContextResult;
  try {
    result = await compactContext(compactOptions(wireMessages));
  } catch (err) {
    const failureKind = (err as { failureKind?: string | undefined } | null)?.failureKind ?? classifyProviderError(err);
    const sizeFailure = failureKind === "context_overflow" || failureKind === "payload_too_large";
    if (!sizeFailure || trimLevel >= COMPACT_TRIM_LEVELS.length) {
      const message = err instanceof Error ? err.message : String(err);
      if (isUnsupportedNativeCompactionEndpointError(message)) {
        const wasDisabled = host.compactionState.nativeMechanismDisabled(identity, "endpoint");
        host.compactionState.disableNativeMechanism(identity, "endpoint");
        if (!wasDisabled) {
          emitCompactionDiagnostic(host, {
            trigger: opts.trigger,
            phase: "unknown",
            implementation: "provider-native",
            reason: `provider-native compact endpoint unsupported; disabling endpoint for this route: ${message}`,
            tokensBefore: opts.tokensBefore,
            tokensAfter: opts.tokensBefore,
            cachePreserved: true,
            background: opts.trigger === "precompute",
            state: "failed",
            durationMs: Date.now() - startedAt,
          });
        }
      }
      throw annotateFailure(err);
    }
    // Size rejection despite fitting the estimate: retry once with the most
    // aggressive content trim before letting the caller fall back locally.
    trimLevel = COMPACT_TRIM_LEVELS.length;
    wireMessages = trimProviderMessages(messages, COMPACT_TRIM_LEVELS[trimLevel - 1]!, coveredByPrefix);
    try {
      result = await compactContext(compactOptions(wireMessages));
    } catch (retryErr) {
      throw annotateFailure(retryErr);
    }
  }
  if (opts.signal?.aborted || host.disposed) return undefined;
  if (!result || !Array.isArray(result.items) || result.items.length === 0) {
    throw new Error("provider-native compaction returned no replacement items");
  }
  const rawCoverage = result.coversMessages ?? messages.length;
  if (!Number.isInteger(rawCoverage) || rawCoverage <= 0) {
    throw new Error("provider-native compaction returned invalid message coverage");
  }
  const coversMessages = Math.min(rawCoverage, messages.length);
  if (coversMessages <= 0) throw new Error("provider-native compaction covered no messages");

  // Reject snapshots whose prefix/window changed while the request was in flight.
  const currentIdentity = nativeCompactionIdentity({
    config: host.config,
    model: host.model,
    providerOverride: host.providerOverride,
  });
  if (currentIdentity !== identity) return undefined;
  if (opts.background) {
    if (eventSequenceHash(host.events.slice(0, snapshot.eventCount)) !== snapshot.sequenceHash) return undefined;
    const active = host.compactionState.nativeWindow();
    if (active !== snapshot.previousWindow && !(active === null && snapshot.previousWindow === undefined)) return undefined;
  }

  const window: NativeCompactionWindow = { coversMessages, items: result.items, identity };
  host.compactionState.setNativeWindow(window);
  const nativeEvent = nativeCompactionWindowEvent({
    window,
    identity,
    model: host.model,
    provider: provider.name,
  });
  host.appendEvent(nativeEvent);
  if (host.persistEvent) await host.persistEvent(nativeEvent).catch(() => undefined);
  host.notify(nativeEvent);
  host.clearMediaLimits?.();
  host.usageState.markContextChanged();
  if (result.usage) recordAuxiliaryUsage(host, "compaction", result.usage, snapshot.model);
  const tokensAfter = effectiveTranscriptTokens(host);
  emitCompactionDiagnostic(host, {
    trigger: opts.trigger,
    phase: "summarize",
    implementation: "provider-native",
    reason:
      `provider-native compaction replaced ${coversMessages} sent message(s)` +
      (trimLevel > 0 ? ` (pre-trimmed at level ${trimLevel})` : ""),
    tokensBefore: opts.tokensBefore,
    tokensAfter,
    cachePreserved: false,
    ...(opts.trigger === "precompute" ? { background: true, state: "staged" as const } : {}),
    durationMs: Date.now() - startedAt,
    ...(result.usage ? { usage: result.usage } : {}),
    model: snapshot.model,
  });
  if (opts.hookTrigger) {
    await host.hooks.runPostCompact(opts.hookTrigger, "").catch(() => undefined);
  }
  return { window, tokensBefore: opts.tokensBefore, tokensAfter };
}

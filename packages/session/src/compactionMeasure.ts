import { buildProviderMessages } from "@codepilot/agentloop/agentMessages.js";
import { buildProviderToolDefs, decideLazyMcp, selectToolsForTurn } from "@codepilot/agentloop/toolSelection.js";
import {
  DEFAULT_COMPACTION_FRACTION,
  estimateEventTokens,
  lastObservedOutputTokens,
  resolveCompactionPolicy,
  splitCachedSystemPrompt,
} from "@codepilot/context/compaction.js";
import { capabilitiesForModel, estimateTokens, lookupContextWindow } from "@codepilot/context/tokens.js";
import { zodToJsonSchema, type ToolDef } from "@codepilot/kernel/types.js";
import { resolveDeferredWire } from "@codepilot/kernel/wirePolicy.js";
import { resolveCompactionProvenance } from "./compaction/provenance.js";
import { activeNativeWindow, measureNativeWindow } from "./nativeAccounting.js";
import { reasoningReplayPolicyForHost } from "./reasoningPolicy.js";
import type { CompactHost } from "./compactionBind.js";
import { mediaPreflightPolicyForHost, mediaTokenSavingForHost } from "./mediaAccounting.js";
import { extractSkillsSection } from "./sessionHelpers.js";
import { buildProvider } from "./sessionUtils.js";
import { applyModelToolPolicy, filterToolsByModeFromRegistry } from "./tools/index.js";

/**
 * Hybrid estimate of the tokens the NEXT send will cost. Prefers the
 * provider's last measured prompt size as an anchor and adds a heuristic
 * estimate for only the events appended after that measurement, so a large
 * tool_result produced this turn (before the next response) is reflected
 * immediately. With no anchor (before the first response, or just after a
 * model switch / compaction) `fallback` stands in.
 */
export function effectiveContextTokens(host: CompactHost, fallback: number): number {
  const anchor = host.usageState.anchor();
  if (anchor && anchor.input > 0) {
    const trailing = host.events.slice(anchor.eventCount);
    if (trailing.length === 0) return anchor.input;
    const trailingTokens = estimateEventTokens(trailing, estimateTokens, reasoningReplayPolicyForHost(host));
    const bounds = host.mediaBounds?.();
    if (bounds || (anchor.mediaSaving ?? 0) > 0) {
      // The anchor already reflects the media the measured request dropped.
      // Compare that baseline with the current request-wide saving so a new
      // trailing attachment that displaces an older prefix attachment does
      // not temporarily overstate the prompt (and trigger a premature cut).
      const currentSaving = mediaTokenSavingForHost(host, host.events);
      const delta = currentSaving - (anchor.mediaSaving ?? 0);
      return Math.max(0, anchor.input + trailingTokens - delta);
    }
    return anchor.input + trailingTokens;
  }
  const providerInputTokens = Math.max(0, host.usageState.lastInputTokens());
  return providerInputTokens > 0 ? providerInputTokens : fallback;
}

const toolDefTokenCache = new WeakMap<object, number>();

function toolDefinitionTokens(tool: ToolDef): number {
  const cached = toolDefTokenCache.get(tool);
  if (cached !== undefined) return cached;
  const def = {
    name: tool.name,
    description: tool.description,
    inputSchema: zodToJsonSchema(tool.inputSchema),
  };
  const tokens = estimateTokens(JSON.stringify(def));
  toolDefTokenCache.set(tool, tokens);
  return tokens;
}

export interface ContextReport {
  totalTokens: number;
  sentTokens: number;
  providerInputTokens: number;
  window: number;
  triggerThreshold: number;
  triggerFraction: number;
  usagePercent: number;
  autoCompactEnabled: boolean;
  byEventType: { type: string; tokens: number; count: number }[];
  byCategory: {
    category: string;
    tokens: number;
    isDeferred?: boolean | undefined;
  }[];
  nativeCompaction?: { coversMessages: number; coveredTokens: number; itemsTokens: number } | undefined;
  topFileReads: { path: string; reads: number; tokens: number }[];
  duplicateReads: { path: string; reads: number }[];
}

interface ContextReportCacheEntry {
  eventsRef: readonly import("@codepilot/contracts/events.js").Event[];
  eventsLen: number;
  lastEvent: unknown;
  configRef: CompactHost["config"];
  model: string;
  mode: string;
  providerOverride: unknown;
  systemPromptRef: CompactHost["systemPromptCache"];
  anchorInput: number;
  anchorEventCount: number;
  anchorMediaSaving: number;
  mediaBoundsKey: string;
  lastInput: number;
  nativeWindowRef: unknown;
  tools: readonly ToolDef[];
  advertised: readonly string[];
  activated: readonly string[];
  report: ContextReport;
}

const reportCache = new WeakMap<object, ContextReportCacheEntry>();

function sameStrings(set: ReadonlySet<string>, snapshot: readonly string[]): boolean {
  if (set.size !== snapshot.length) return false;
  let i = 0;
  for (const value of set) {
    if (snapshot[i++] !== value) return false;
  }
  return true;
}

function sameToolRefs(tools: readonly ToolDef[], snapshot: readonly ToolDef[]): boolean {
  if (tools.length !== snapshot.length) return false;
  for (let i = 0; i < tools.length; i++) {
    if (tools[i] !== snapshot[i]) return false;
  }
  return true;
}

/**
 * Produce a structured breakdown of the session's context usage for the
 * `/context` command. Returns total estimated tokens, a per-event-type
 * breakdown, the context window + trigger threshold, usage %, and a list
 * of files that have been read more than once (dedup hint).
 *
 * Memoized per host until the transcript, usage measurement, active native
 * window, tool registry, system prompt, or model/mode/config changes: the web
 * gauge and task panel both request this on every transcript/usage update.
 */
export function contextReport(host: CompactHost): ContextReport {
  const events = host.events;
  const anchor = host.usageState.anchor();
  const anchorInput = anchor?.input ?? 0;
  const anchorEventCount = anchor?.eventCount ?? -1;
  const anchorMediaSaving = anchor?.mediaSaving ?? 0;
  const mediaBoundsKey = JSON.stringify(host.mediaBounds?.() ?? null);
  const lastInput = host.usageState.lastInputTokens();
  const nativeWindowRef = activeNativeWindow(host) ?? null;
  const tools = host.toolRegistry.all();
  const cached = reportCache.get(host);
  if (
    cached &&
    cached.eventsRef === events &&
    cached.eventsLen === events.length &&
    cached.lastEvent === events[events.length - 1] &&
    cached.configRef === host.config &&
    cached.model === host.model &&
    cached.mode === host.mode &&
    cached.providerOverride === host.providerOverride &&
    cached.systemPromptRef === host.systemPromptCache &&
    cached.anchorInput === anchorInput &&
    cached.anchorEventCount === anchorEventCount &&
    cached.anchorMediaSaving === anchorMediaSaving &&
    cached.mediaBoundsKey === mediaBoundsKey &&
    cached.lastInput === lastInput &&
    cached.nativeWindowRef === nativeWindowRef &&
    sameToolRefs(tools, cached.tools) &&
    sameStrings(host.advertisedToolNames, cached.advertised) &&
    sameStrings(host.activatedToolNames, cached.activated)
  ) {
    return cached.report;
  }
  const report = computeContextReport(host, tools);
  reportCache.set(host, {
    eventsRef: events,
    eventsLen: events.length,
    lastEvent: events[events.length - 1],
    configRef: host.config,
    model: host.model,
    mode: host.mode,
    providerOverride: host.providerOverride,
    systemPromptRef: host.systemPromptCache,
    anchorInput,
    anchorEventCount,
    anchorMediaSaving,
    mediaBoundsKey,
    lastInput,
    nativeWindowRef,
    tools,
    advertised: [...host.advertisedToolNames],
    activated: [...host.activatedToolNames],
    report,
  });
  return report;
}

function computeContextReport(host: CompactHost, tools: readonly ToolDef[]): ContextReport {
  const modelCaps = capabilitiesForModel(host.config, host.model);
  const modelWindow = lookupContextWindow(host.model, undefined, modelCaps);
  const statedWindow = typeof host.config.contextWindow === "number" && host.config.contextWindow > 0 ? host.config.contextWindow : modelCaps?.contextWindow;
  const window = statedWindow ?? 0;
  // Use the SAME geometry as the real compaction path (`maybeCompact`), which
  // reserves output tokens — so the displayed trigger line matches where
  // compaction actually fires, not a plain `window × fraction`.
  const trigger =
    window > 0
      ? resolveCompactionPolicy({
          window,
          thresholdFraction: host.config.compactionThreshold,
          backgroundThresholdFraction: host.config.backgroundCompactionThreshold,
          maxTokens: host.config.maxTokens,
          maxOutputTokens: modelWindow.maxOutputTokens,
          outputNeedTokens: lastObservedOutputTokens(host.events),
          ...(modelCaps?.autoCompactScope?.triggerTokens !== undefined ? { triggerTokens: modelCaps.autoCompactScope.triggerTokens } : {}),
        }).hardTrigger
      : 0;
  const fraction = host.config.compactionThreshold ?? DEFAULT_COMPACTION_FRACTION;
  const { total, byEventType, fileReads, conversationTokens, subagentTokens, lastMessageTokens } = summarizeEventTokens(host);
  const nativeWindow = activeNativeWindow(host);
  const measured = nativeWindow ? measureNativeWindow(host) : undefined;
  let nativeCoveredMessages = 0;
  let nativeCoveredTokens = 0;
  let nativeItemsTokens = 0;
  let nativeCoversAllMessages = false;
  if (nativeWindow && measured) {
    nativeCoveredMessages = measured.coveredMessages;
    nativeCoveredTokens = measured.coveredTokens;
    nativeItemsTokens = measured.itemsTokens;
    nativeCoversAllMessages = nativeCoveredMessages >= measured.totalMessages;
  }

  // Semantic breakdown: what KIND of content fills the window, not just the
  // event type. The system prompt + tool/MCP schemas are sent every turn but
  // live outside the event log, so they must be estimated separately. The
  // event-log total above is the "conversation/subagent" side.
  const sp = host.systemPromptCache;
  // The <skills> catalogue sits inside the stable system-prompt section; when
  // present, count it under its own category and subtract it from `system`.
  const skillsSection = sp ? extractSkillsSection(sp.full) : "";
  const skillsTokens = skillsSection ? estimateTokens(skillsSection) : 0;
  const systemTokens = sp ? Math.max(0, estimateTokens(sp.full) - skillsTokens) : 0;
  // Tool definitions sent to the provider this mode. Split MCP out — its
  // schemas are often the biggest and most surprising contributor. When lazy
  // MCP discovery is active, the individual MCP schemas are NOT sent (only the
  // `mcp` meta-tool is); account for those deferred schemas in a separate
  // bucket that is visible but does not count toward the context total.
  let toolTokens = 0;
  let mcpTokens = 0;
  let mcpDeferredTokens = 0;
  let pluginDeferredTokens = 0;
  const mcpToolCount = tools.filter((t) => t.source === "mcp").length;
  const lazyMcp = decideLazyMcp(mcpToolCount, host.config.mcpToolDiscovery, host.config.mcpLazyThreshold);
  const pluginToolCount = tools.filter((t) => t.source === "plugin").length;
  const lazyPlugin = decideLazyMcp(pluginToolCount, host.config.pluginToolDiscovery ?? "eager", host.config.pluginLazyThreshold);
  // Match the provider tools array (mode → lazy → exposure → stabilize).
  const deferredWire = resolveDeferredWire(host.config);
  const wireTools = selectToolsForTurn(host.toolRegistry, host.mode, {
    lazyMcp,
    lazyPlugin,
    model: host.model,
    toolExposure: host.config.toolExposure,
    editTool: host.config.editTool,
    previouslyAdvertised: host.advertisedToolNames,
    activatedToolNames: host.activatedToolNames,
    deferredWire,
  });
  const wireNames = new Set(wireTools.map((t) => t.name));
  for (const t of wireTools) {
    const tok = toolDefinitionTokens(t);
    if (t.source === "mcp") mcpTokens += tok;
    else toolTokens += tok;
  }
  // Deferred: mode-visible MCP/plugin schemas that lazy discovery hid and
  // stabilize has not stuck on the wire yet (still reachable via meta-tools).
  const modeVisible = applyModelToolPolicy(filterToolsByModeFromRegistry(host.toolRegistry, host.mode), host.model, {
    toolExposure: host.config.toolExposure,
    editTool: host.config.editTool,
  });
  for (const t of modeVisible) {
    if (wireNames.has(t.name)) continue;
    const tok = toolDefinitionTokens(t);
    if (t.source === "mcp" && lazyMcp) mcpDeferredTokens += tok;
    else if (t.source === "plugin" && lazyPlugin) pluginDeferredTokens += tok;
  }
  // A provider-native opaque window replaces the leading covered messages on
  // the wire; reflect that in the effective total/categories while keeping the
  // full append-only log breakdown available for diagnosis. Media blocks the
  // request budget drops are excluded from the wire total as well.
  const mediaSaving = mediaTokenSavingForHost(host, host.events);
  const wireEventTotal = Math.max(0, total - mediaSaving);
  let effectiveEventTotal = wireEventTotal;
  let effectiveConversationTokens = conversationTokens;
  let effectiveSubagentTokens = subagentTokens;
  let effectiveLastMessageTokens = lastMessageTokens;
  if (nativeWindow) {
    effectiveEventTotal = Math.max(0, wireEventTotal - nativeCoveredTokens) + nativeItemsTokens;
    const coveredFromConversation = Math.min(nativeCoveredTokens, conversationTokens);
    effectiveConversationTokens = Math.max(0, conversationTokens - coveredFromConversation);
    const coveredFromSubagent = Math.max(0, nativeCoveredTokens - coveredFromConversation);
    effectiveSubagentTokens = Math.max(0, subagentTokens - coveredFromSubagent);
    if (nativeCoversAllMessages) effectiveLastMessageTokens = 0;
  }
  // Split the current user message out of the conversation bucket so the two
  // don't double-count. `lastMessage` only counts when it is genuinely part
  // of the (non-subagent) conversation total.
  const conversationRest = Math.max(0, effectiveConversationTokens - effectiveLastMessageTokens);
  const byCategory: {
    category: string;
    tokens: number;
    isDeferred?: boolean | undefined;
  }[] = [
    { category: "system", tokens: systemTokens },
    { category: "skills", tokens: skillsTokens },
    { category: "tools", tokens: toolTokens },
    { category: "mcp", tokens: mcpTokens },
    // Deferred MCP schemas: reachable via the `mcp` meta-tool on demand, not
    // sent each turn — shown for visibility but excluded from the total.
    { category: "mcp_deferred", tokens: mcpDeferredTokens, isDeferred: true },
    // Deferred plugin schemas: reachable via the `tool_catalog` meta-tool on
    // demand — shown for visibility but excluded from the total.
    {
      category: "plugin_deferred",
      tokens: pluginDeferredTokens,
      isDeferred: true,
    },
    ...(nativeWindow ? [{ category: "native_compaction", tokens: nativeItemsTokens }] : []),
    { category: "conversation", tokens: conversationRest },
    { category: "lastMessage", tokens: effectiveLastMessageTokens },
    { category: "subagent", tokens: effectiveSubagentTokens },
  ]
    .filter((c) => c.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens);

  const topFileReads = [...fileReads.entries()]
    .map(([path, v]) => ({ path, reads: v.reads, tokens: v.tokens }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 10);
  const duplicateReads = topFileReads.filter((f) => f.reads > 1).map((f) => ({ path: f.path, reads: f.reads }));
  // `sentTokens` is the accurate per-turn send estimate: event-log tokens
  // PLUS the fixed cost of the system prompt + skills + tool/MCP schemas,
  // which ride every request but live outside the event log. The gauge
  // percentage is driven by this grand total — the plain event-log `total`
  // understates real usage by that fixed cost.
  const sentTokens = effectiveEventTotal + systemTokens + skillsTokens + toolTokens + mcpTokens;
  // Hybrid estimate shared with the compaction precheck: measured anchor plus
  // an estimate for only the events appended after it (so a large tool_result
  // produced this turn is reflected immediately), falling back to the full
  // `sentTokens` estimate when there is no anchor.
  const providerInputTokens = Math.max(0, host.usageState.lastInputTokens());
  const effectiveTotal = effectiveContextTokens(host, sentTokens);
  return {
    // Kept for back-compat: the event-log-only total some callers rely on.
    totalTokens: total,
    // The full per-turn send estimate (event log + system + tools + MCP).
    sentTokens,
    // Provider-reported prompt size from the last request (0 until the first
    // response), the most accurate numerator when available.
    providerInputTokens,
    window,
    triggerThreshold: trigger,
    triggerFraction: fraction,
    usagePercent: window > 0 ? Math.round((effectiveTotal / window) * 100) : 0,
    autoCompactEnabled: host.config.autoCompact !== false,
    byEventType,
    byCategory,
    ...(nativeWindow
      ? {
          nativeCompaction: {
            coversMessages: nativeCoveredMessages,
            coveredTokens: nativeCoveredTokens,
            itemsTokens: nativeItemsTokens,
          },
        }
      : {}),
    topFileReads,
    duplicateReads,
  };
}

interface EventTokenScanState {
  eventsRef: readonly import("@codepilot/contracts/events.js").Event[];
  eventsLen: number;
  lastEvent: unknown;
  replayKey: string;
  total: number;
  conversationTokens: number;
  subagentTokens: number;
  lastMessageTokens: number;
  byType: Map<string, { tokens: number; count: number }>;
  fileReads: Map<string, { reads: number; tokens: number }>;
}

const eventTokenScans = new WeakMap<object, EventTokenScanState>();

function summarizeEventTokens(host: CompactHost): {
  total: number;
  byEventType: { type: string; tokens: number; count: number }[];
  fileReads: Map<string, { reads: number; tokens: number }>;
  conversationTokens: number;
  subagentTokens: number;
  lastMessageTokens: number;
} {
  const events = host.events;
  const replay = reasoningReplayPolicyForHost(host);
  const replayKey = String(replay);
  const previous = eventTokenScans.get(host);
  let state: EventTokenScanState;
  let start = 0;
  if (
    previous &&
    previous.replayKey === replayKey &&
    previous.eventsRef === events &&
    events.length >= previous.eventsLen &&
    (previous.eventsLen === 0 || events[previous.eventsLen - 1] === previous.lastEvent)
  ) {
    const added = events.slice(previous.eventsLen);
    const needsFull = replay === "current-turn" && added.some((e) => e.type === "message" && e.role === "user");
    if (!needsFull) {
      state = previous;
      start = previous.eventsLen;
    } else {
      state = emptyEventTokenScan(events, replayKey);
    }
  } else {
    state = emptyEventTokenScan(events, replayKey);
  }
  for (let i = start; i < events.length; i++) {
    const e = events[i]!;
    const tok = estimateEventTokens([e], estimateTokens, replay);
    state.total += tok;
    if (e.type === "subagent") state.subagentTokens += tok;
    else state.conversationTokens += tok;
    if (e.type === "message" && e.role === "user") state.lastMessageTokens = tok;
    const key = e.type;
    const cur = state.byType.get(key) ?? { tokens: 0, count: 0 };
    cur.tokens += tok;
    cur.count += 1;
    state.byType.set(key, cur);
    // read_file tool_call carries the path in input.path.
    if (e.type === "tool_call" && (e as { name?: string | undefined }).name === "read_file") {
      const inp = (e as { input?: { path?: string | undefined } | undefined }).input;
      const p = inp?.path;
      if (typeof p === "string") {
        const fr = state.fileReads.get(p) ?? { reads: 0, tokens: 0 };
        fr.reads += 1;
        fr.tokens += tok;
        state.fileReads.set(p, fr);
      }
    }
  }
  state.eventsLen = events.length;
  state.lastEvent = events[events.length - 1];
  eventTokenScans.set(host, state);
  const byEventType = [...state.byType.entries()].map(([type, v]) => ({ type, tokens: v.tokens, count: v.count })).sort((a, b) => b.tokens - a.tokens);
  return {
    total: state.total,
    byEventType,
    fileReads: state.fileReads,
    conversationTokens: state.conversationTokens,
    subagentTokens: state.subagentTokens,
    lastMessageTokens: state.lastMessageTokens,
  };
}

function emptyEventTokenScan(events: readonly import("@codepilot/contracts/events.js").Event[], replayKey: string): EventTokenScanState {
  return {
    eventsRef: events,
    eventsLen: 0,
    lastEvent: undefined,
    replayKey,
    total: 0,
    conversationTokens: 0,
    subagentTokens: 0,
    lastMessageTokens: 0,
    byType: new Map(),
    fileReads: new Map(),
  };
}

async function countPromptTokens(host: CompactHost): Promise<{ inputTokens: number } | null> {
  if (host.disposed) return null;
  const provider = host.providerOverride ?? buildProvider(host.config);
  if (typeof provider.countTokens !== "function") return null;
  try {
    if (!host.systemPromptCache) {
      await host.rebuildSystemPrompt().catch(() => undefined);
    }
    const cachedSystem = splitCachedSystemPrompt(host.systemPromptCache);
    const systemPrompt = cachedSystem.systemPrompt;
    const provenance = resolveCompactionProvenance({ config: host.config, model: host.model, provider });
    const mediaBounds = host.mediaBounds?.();
    const messages = buildProviderMessages(host.events, [], "", undefined, {
      ...provenance,
      reasoningReplay: reasoningReplayPolicyForHost(host),
      mediaPolicy: mediaPreflightPolicyForHost(host, provenance.model, provenance.provider ?? provider.name),
      ...(mediaBounds ? { mediaBounds } : {}),
    });
    const lazyMcp = decideLazyMcp(host.toolRegistry.all().filter((t) => t.source === "mcp").length, host.config.mcpToolDiscovery, host.config.mcpLazyThreshold);
    const tools = buildProviderToolDefs(host.toolRegistry, host.mode, {
      lazyMcp,
      model: host.model,
      toolExposure: host.config.toolExposure,
      editTool: host.config.editTool,
      previouslyAdvertised: host.advertisedToolNames,
      activatedToolNames: host.activatedToolNames,
      deferredWire: resolveDeferredWire(host.config),
    });
    const res = await provider.countTokens({
      model: host.model,
      systemPrompt,
      messages,
      tools,
    });
    return { inputTokens: res.inputTokens };
  } catch {
    return null;
  }
}

/** Explicit server-side token count for compaction calibration tests/API.
 * The per-turn compaction trigger uses the free measured anchor instead of
 * making a provider network call on every turn. */
export async function countPromptTokensForCompaction(host: CompactHost): Promise<{ inputTokens: number } | null> {
  return countPromptTokens(host);
}

/**
 * Exact prompt token count via the provider's count-tokens API, for the
 * `/context --precise` opt-in. Gated behind `context.preciseCount: "on-demand"`.
 */
export async function preciseContextCount(host: CompactHost): Promise<{ inputTokens: number } | null> {
  if (host.config.context?.preciseCount !== "on-demand") return null;
  return countPromptTokens(host);
}

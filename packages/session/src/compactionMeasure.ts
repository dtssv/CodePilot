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
import { zodToJsonSchema } from "@codepilot/kernel/types.js";
import { resolveDeferredWire } from "@codepilot/kernel/wirePolicy.js";
import { resolveCompactionProvenance } from "./compaction/provenance.js";
import type { CompactHost } from "./compactionBind.js";
import { extractSkillsSection } from "./sessionHelpers.js";
import { buildProvider } from "./sessionUtils.js";
import { applyModelToolPolicy, filterToolsByModeFromRegistry } from "./tools/index.js";

/**
 * Hybrid estimate of the tokens the NEXT send will cost. Prefers the
 * provider's last measured prompt size as an anchor and adds a heuristic
 * estimate for only the events appended after that measurement, so a large
 * tool_result produced this turn (before the next response) is reflected
 * immediately. With no anchor (before the first response, or just after a
 * model switch / compaction) `fallback` stands in. Shared by `contextReport`
 * (gauge) and `ensureContextUnderWindow` (compaction precheck) so both read
 * the same number.
 */
export function effectiveContextTokens(host: CompactHost, fallback: number): number {
  const anchor = host.usageState.anchor();
  if (anchor && anchor.input > 0) {
    const trailing = host.events.slice(anchor.eventCount);
    const trailingTokens = trailing.length > 0 ? estimateEventTokens(trailing, estimateTokens) : 0;
    return anchor.input + trailingTokens;
  }
  const providerInputTokens = Math.max(0, host.usageState.lastInputTokens());
  return providerInputTokens > 0 ? providerInputTokens : fallback;
}

/**
 * Produce a structured breakdown of the session's context usage for the
 * `/context` command. Returns total estimated tokens, a per-event-type
 * breakdown, the context window + trigger threshold, usage %, and a list
 * of files that have been read more than once (dedup hint).
 */
export function contextReport(host: CompactHost): {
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
  topFileReads: { path: string; reads: number; tokens: number }[];
  duplicateReads: { path: string; reads: number }[];
} {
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
          maxTokens: host.config.maxTokens,
          maxOutputTokens: modelWindow.maxOutputTokens,
          outputNeedTokens: lastObservedOutputTokens(host.events),
          ...(modelCaps?.autoCompactScope?.triggerTokens !== undefined ? { triggerTokens: modelCaps.autoCompactScope.triggerTokens } : {}),
        }).hardTrigger
      : 0;
  const fraction = host.config.compactionThreshold ?? DEFAULT_COMPACTION_FRACTION;
  const { total, byEventType, fileReads } = summarizeEventTokens(host);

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
  // Surface the last user turn separately so the breakdown can show
  // "this message vs. everything before it".
  let lastMessageTokens = 0;
  for (let i = host.events.length - 1; i >= 0; i--) {
    const e = host.events[i]!;
    if (e.type === "message" && e.role === "user") {
      lastMessageTokens = estimateEventTokens([e], estimateTokens);
      break;
    }
  }
  // Tool definitions sent to the provider this mode. Split MCP out — its
  // schemas are often the biggest and most surprising contributor. When lazy
  // MCP discovery is active, the individual MCP schemas are NOT sent (only the
  // `mcp` meta-tool is); account for those deferred schemas in a separate
  // bucket that is visible but does not count toward the context total.
  let toolTokens = 0;
  let mcpTokens = 0;
  let mcpDeferredTokens = 0;
  let pluginDeferredTokens = 0;
  const mcpToolCount = host.toolRegistry.all().filter((t) => t.source === "mcp").length;
  const lazyMcp = decideLazyMcp(mcpToolCount, host.config.mcpToolDiscovery, host.config.mcpLazyThreshold);
  const pluginToolCount = host.toolRegistry.all().filter((t) => t.source === "plugin").length;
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
    const def = {
      name: t.name,
      description: t.description,
      inputSchema: zodToJsonSchema(t.inputSchema),
    };
    const tok = estimateTokens(JSON.stringify(def));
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
    const def = {
      name: t.name,
      description: t.description,
      inputSchema: zodToJsonSchema(t.inputSchema),
    };
    const tok = estimateTokens(JSON.stringify(def));
    if (t.source === "mcp" && lazyMcp) mcpDeferredTokens += tok;
    else if (t.source === "plugin" && lazyPlugin) pluginDeferredTokens += tok;
  }
  // Event-log tokens split into conversation vs sub-agent work.
  let subagentTokens = 0;
  let conversationTokens = 0;
  for (const e of host.events) {
    const tok = estimateEventTokens([e], estimateTokens);
    if (e.type === "subagent") subagentTokens += tok;
    else conversationTokens += tok;
  }
  // Split the current user message out of the conversation bucket so the two
  // don't double-count. `lastMessage` only counts when it is genuinely part
  // of the (non-subagent) conversation total.
  const conversationRest = Math.max(0, conversationTokens - lastMessageTokens);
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
    { category: "conversation", tokens: conversationRest },
    { category: "lastMessage", tokens: lastMessageTokens },
    { category: "subagent", tokens: subagentTokens },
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
  const sentTokens = total + systemTokens + skillsTokens + toolTokens + mcpTokens;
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
    topFileReads,
    duplicateReads,
  };
}

function summarizeEventTokens(host: CompactHost): {
  total: number;
  byEventType: { type: string; tokens: number; count: number }[];
  fileReads: Map<string, { reads: number; tokens: number }>;
} {
  const byType = new Map<string, { tokens: number; count: number }>();
  let total = 0;
  // Track file reads for dedup hints.
  const fileReads = new Map<string, { reads: number; tokens: number }>();
  for (const e of host.events) {
    const tok = estimateEventTokens([e], estimateTokens);
    total += tok;
    const key = e.type;
    const cur = byType.get(key) ?? { tokens: 0, count: 0 };
    cur.tokens += tok;
    cur.count += 1;
    byType.set(key, cur);
    // read_file tool_call carries the path in input.path.
    if (e.type === "tool_call" && (e as { name?: string | undefined }).name === "read_file") {
      const inp = (e as { input?: { path?: string | undefined } | undefined }).input;
      const p = inp?.path;
      if (typeof p === "string") {
        const fr = fileReads.get(p) ?? { reads: 0, tokens: 0 };
        fr.reads += 1;
        fr.tokens += tok;
        fileReads.set(p, fr);
      }
    }
  }
  const byEventType = [...byType.entries()].map(([type, v]) => ({ type, tokens: v.tokens, count: v.count })).sort((a, b) => b.tokens - a.tokens);
  return { total, byEventType, fileReads };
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
    const messages = buildProviderMessages(host.events, [], "", undefined, resolveCompactionProvenance({ config: host.config, model: host.model, provider }));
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

/** Server token count for compaction calibration. Runs whenever the provider
 * implements countTokens; a failed count falls back to the local estimate. */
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

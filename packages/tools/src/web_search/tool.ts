import type { WebSearchProvider } from "@codepilot/contracts/config.js";
import { sanitizeUntrustedMcpText } from "@codepilot/mcp/mcpResultSanitize.js";
import type { ToolContext, ToolDef, ToolResult } from "@codepilot/kernel/types.js";
import { z } from "zod";
import {
  isBuiltinSearchHost,
  listAutoSearchBackends,
  type ResolvedSearchBackend,
  resolveSearchLocale,
  searchCredentialHint,
  searchProviderMetadata,
  webSearchHosts,
} from "./backend.js";
import {
  activeSearchCooldowns,
  classifyBackendSearchError,
  recordSearchFailure,
  recordSearchSuccess,
  type SearchCooldownEntry,
  searchBackendKey,
} from "./cooldown.js";
import { filterSearchHitsByDomain, formatSearchResultsForModel } from "./filter.js";
import { braveSearch } from "./providers/brave.js";
import { customSearch } from "./providers/custom.js";
import { duckDuckGoSearch } from "./providers/duckduckgo.js";
import { exaSearch } from "./providers/exa.js";
import { firecrawlSearch } from "./providers/firecrawl.js";
import { googleSearch } from "./providers/google.js";
import { parallelSearch } from "./providers/parallel.js";
import { serperSearch } from "./providers/serper.js";
import { tavilySearch } from "./providers/tavily.js";
import { classifySearchError, formatFetchError, SEARCH_TIMEOUT_MS, type SearchErrorKind, type SearchHit } from "./types.js";

const schema = z.object({
  query: z.string().min(1).describe("Search query"),
  max_results: z.number().int().min(1).max(20).optional().describe("Max results (default 8)"),
  language: z
    .string()
    .optional()
    .describe("Override result language (ISO-639-1, e.g. 'zh', 'en', 'ja'). " + "Defaults to auto-detect from the query script, else webSearch.language."),
  region: z
    .string()
    .optional()
    .describe("Override result region (ISO-3166-1 alpha-2, e.g. 'cn', 'us', 'jp'). " + "Defaults to auto-detect from the query script, else webSearch.region."),
  freshness: z.enum(["day", "week", "month", "year"]).optional().describe("Restrict results to this recency window (overrides webSearch.freshness)."),
  allowed_domains: z
    .array(z.string().min(1))
    .optional()
    .describe(
      "Only keep results whose host matches one of these domains (e.g. ['docs.python.org', 'github.com']). " +
        "Merged with webSearch.allowedDomains when both are set.",
    ),
  blocked_domains: z
    .array(z.string().min(1))
    .optional()
    .describe("Drop results whose host matches one of these domains. " + "Merged with webSearch.blockedDomains when both are set."),
});

const outputSchema = z.object({
  results: z.array(z.object({ title: z.string(), url: z.string(), snippet: z.string() })),
  search: z
    .object({
      provider: z.string(),
      engineId: z.string().optional(),
      costModel: z.string(),
      privacyHosts: z.array(z.string()),
      needsKey: z.boolean(),
      signupUrl: z.string().optional(),
      dataRetentionNote: z.string().optional(),
      fallback: z.array(z.object({ provider: z.string(), reason: z.string() })).optional(),
      cooldownSkips: z.array(z.object({ provider: z.string(), kind: z.string() })).optional(),
      affinity: z.boolean().optional(),
      hiddenFallback: z.boolean().optional(),
      errorKind: z.string().optional(),
    })
    .optional(),
});

type WebSearchInput = z.infer<typeof schema>;
type SearchDecision = { provider: WebSearchProvider; reason: SearchErrorKind };
type CooldownSkip = { provider: string; kind: SearchErrorKind; until: number };
type SearchAttempt = {
  provider: string;
  latencyMs: number;
  outcome: "success" | "error";
  kind?: SearchErrorKind | undefined;
};
type SearchLocale = ReturnType<typeof resolveSearchLocale>;
type AttemptCleanup = { current: (() => void) | undefined };

type SearchRunState = {
  explicitProvider: boolean;
  backends: ResolvedSearchBackend[];
  candidates: ResolvedSearchBackend[];
  cooldownSkips: CooldownSkip[];
  lastErr: unknown;
  lastBackend: ResolvedSearchBackend | undefined;
  lastTimeoutMs: number;
  used: ResolvedSearchBackend | undefined;
  hits: SearchHit[];
  failures: SearchDecision[];
  attempts: SearchAttempt[];
  affinityHit: boolean;
};

/** Process-local session affinity. This is deliberately not a random choice:
 * it only reuses the provider that already succeeded for this session. */
const sessionAffinity = new Map<string, string>();

function affinityKey(ctx: { cwd: string; sessionId?: string | undefined }): string | undefined {
  return ctx.sessionId ? `${ctx.cwd}\0${ctx.sessionId}` : undefined;
}

function fallbackAllowed(kind: SearchErrorKind): boolean {
  // Auto mode treats provider-specific faults (including unrecognized ones)
  // as lane failures. Only configuration faults are deterministic across the
  // whole chain and therefore fail without probing every remaining provider.
  return kind !== "config";
}

// Structured keyless lanes are only useful when they answer quickly; a
// bounded 10s lane keeps the enlarged chain from spending the whole tool
// budget before custom/keyed fallbacks. HTML/keyed/custom attempts keep
// the legacy 20s budget.
function attemptTimeoutMs(provider: ResolvedSearchBackend["provider"]): number {
  return provider === "exa" || provider === "tavily" || provider === "parallel" || provider === "firecrawl" ? 10_000 : SEARCH_TIMEOUT_MS;
}

async function runSearchBackend(
  backend: ResolvedSearchBackend,
  input: WebSearchInput,
  max: number,
  locale: SearchLocale,
  signal: AbortSignal,
  ctx: ToolContext,
): Promise<SearchHit[]> {
  switch (backend.provider) {
    case "exa":
      return exaSearch(input.query, max, backend, locale, signal);
    case "tavily":
      return tavilySearch(input.query, max, backend, locale, signal);
    case "parallel":
      return parallelSearch(input.query, max, backend, locale, signal);
    case "firecrawl":
      return firecrawlSearch(input.query, max, backend, locale, signal);
    case "brave":
      return braveSearch(input.query, max, backend, locale, signal, ctx);
    case "serper":
      return serperSearch(input.query, max, backend, locale, signal, ctx);
    case "google":
      return googleSearch(input.query, max, backend, locale, signal, ctx);
    case "custom":
      return customSearch(input.query, max, backend.custom, locale, signal, {
        storedKey: backend.apiKey,
        env: backend.env,
      });
    default:
      return duckDuckGoSearch(input.query, max, locale, signal);
  }
}

async function runSearchAttempts(params: {
  input: WebSearchInput;
  ctx: ToolContext;
  backends: ResolvedSearchBackend[];
  max: number;
  locale: SearchLocale;
  cleanupAttempt: AttemptCleanup;
}): Promise<SearchRunState> {
  const { input, ctx, backends, max, locale, cleanupAttempt } = params;
  const startAttempt = (timeoutMs: number): AbortSignal => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    const listens = Boolean(ctx.signal && !ctx.signal.aborted);
    if (ctx.signal) {
      if (ctx.signal.aborted) controller.abort();
      else ctx.signal.addEventListener("abort", onAbort, { once: true });
    }
    cleanupAttempt.current = () => {
      clearTimeout(timer);
      if (listens) ctx.signal!.removeEventListener("abort", onAbort);
    };
    return controller.signal;
  };

  const explicitProvider = Boolean(ctx.config?.webSearch?.provider);
  const cooldowns = explicitProvider ? new Map<string, SearchCooldownEntry & { backendKey: string }>() : await activeSearchCooldowns(ctx.cwd, backends);
  const ordered = [...backends];
  let affinityHit = false;
  const affKey = affinityKey(ctx);
  if (!explicitProvider && affKey) {
    const wanted = sessionAffinity.get(affKey);
    const index = wanted ? ordered.findIndex((b) => searchBackendKey(b) === wanted) : -1;
    if (index > 0 && !cooldowns.has(searchBackendKey(ordered[index]!))) {
      const [preferred] = ordered.splice(index, 1);
      ordered.unshift(preferred!);
      affinityHit = true;
    } else if (index === 0 && wanted && !cooldowns.has(wanted)) {
      affinityHit = true;
    }
  }
  const cooldownSkips: CooldownSkip[] = [];
  const candidates: ResolvedSearchBackend[] = [];
  for (const backend of ordered) {
    const row = cooldowns.get(searchBackendKey(backend));
    if (row)
      cooldownSkips.push({
        provider: backend.provider,
        kind: row.kind,
        until: row.until,
      });
    else candidates.push(backend);
  }

  let lastErr: unknown = candidates.length === 0 ? new Error("all configured search providers are in cooldown") : undefined;
  let lastBackend: ResolvedSearchBackend | undefined;
  let lastTimeoutMs = SEARCH_TIMEOUT_MS;
  let used: ResolvedSearchBackend | undefined;
  let hits: SearchHit[] = [];
  const failures: SearchDecision[] = [];
  const attempts: SearchAttempt[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const backend = candidates[i]!;
    lastBackend = backend;
    const startedAt = Date.now();
    lastTimeoutMs = attemptTimeoutMs(backend.provider);
    const signal = startAttempt(lastTimeoutMs);
    try {
      hits = await runSearchBackend(backend, input, max, locale, signal, ctx);
      attempts.push({
        provider: backend.provider,
        latencyMs: Date.now() - startedAt,
        outcome: "success",
      });
      used = backend;
      lastErr = undefined;
      await recordSearchSuccess(ctx.cwd, backend);
      if (!explicitProvider && affKey) sessionAffinity.set(affKey, searchBackendKey(backend));
      break;
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      lastErr = err;
      const cls = classifyBackendSearchError(backend, err);
      attempts.push({
        provider: backend.provider,
        latencyMs: Date.now() - startedAt,
        outcome: "error",
        kind: cls.kind,
      });
      failures.push({ provider: backend.provider, reason: cls.kind });
      await recordSearchFailure(ctx.cwd, backend, err);
      const more = i < candidates.length - 1;
      if (!more || explicitProvider || !fallbackAllowed(cls.kind)) break;
    } finally {
      cleanupAttempt.current?.();
      cleanupAttempt.current = undefined;
    }
  }

  return {
    explicitProvider,
    backends,
    candidates,
    cooldownSkips,
    lastErr,
    lastBackend,
    lastTimeoutMs,
    used,
    hits,
    failures,
    attempts,
    affinityHit,
  };
}

function buildSearchMeta(state: SearchRunState, backend: ResolvedSearchBackend, extra?: Record<string, unknown>): Record<string, unknown> {
  return {
    provider: backend.engineId ?? backend.provider,
    engineId: backend.engineId,
    ...searchProviderMetadata(backend),
    ...(state.failures.length > 0 ? { fallback: state.failures } : {}),
    ...(state.cooldownSkips.length > 0
      ? {
          cooldownSkips: state.cooldownSkips.map(({ provider, kind }) => ({
            provider,
            kind,
          })),
        }
      : {}),
    ...(state.affinityHit ? { affinity: true } : {}),
    hiddenFallback: false,
    ...extra,
  };
}

function searchPolicyLines(state: SearchRunState, backend: ResolvedSearchBackend): string[] {
  const meta = searchProviderMetadata(backend);
  const lines = [
    `Search provider: ${backend.engineId ?? backend.provider} (cost: ${meta.costModel}; query sent to ${meta.privacyHosts.join(", ") || "unresolved host"})`,
  ];
  for (const failure of state.failures) {
    const hint = failure.reason === "auth" ? searchCredentialHint(failure.provider) : undefined;
    lines.push(`fallback ${failure.provider}: ${failure.reason}${hint ? ` — credential rejected; check ${hint}` : ""}`);
  }
  for (const skip of state.cooldownSkips) {
    lines.push(`skipped ${skip.provider}: ${skip.kind} cooldown until ${new Date(skip.until).toISOString()}`);
  }
  if (state.affinityHit) lines.push("session affinity: reusing the last successful provider");
  return lines;
}

function annotateSearchSpan(ctx: ToolContext, state: SearchRunState, backend: ResolvedSearchBackend, errorKind?: SearchErrorKind): void {
  if (!ctx.span) return;
  const meta = searchProviderMetadata(backend);
  const attrs = ctx.span.attributes;
  attrs["web_search.provider"] = backend.engineId ?? backend.provider;
  attrs["web_search.cost_model"] = meta.costModel;
  attrs["web_search.privacy_hosts"] = meta.privacyHosts;
  attrs["web_search.attempt_count"] = state.attempts.length;
  attrs["web_search.attempt_latency_ms"] = state.attempts.map((attempt) => attempt.latencyMs);
  attrs["web_search.attempt_providers"] = state.attempts.map((attempt) => attempt.provider);
  if (state.failures.length > 0) {
    attrs["web_search.fallbacks"] = state.failures.map((failure) => `${failure.provider}:${failure.reason}`);
  }
  if (state.cooldownSkips.length > 0) {
    attrs["web_search.cooldown_skips"] = state.cooldownSkips.map((skip) => `${skip.provider}:${skip.kind}`);
  }
  if (state.affinityHit) attrs["web_search.affinity"] = true;
  if (errorKind) attrs["web_search.error_kind"] = errorKind;
}

function formatSearchFailureResponse(ctx: ToolContext, state: SearchRunState): ToolResult {
  const backend = state.lastBackend ?? state.candidates[0] ?? state.backends[0]!;
  const cls = classifySearchError(state.lastErr ?? new Error("no backend"));
  const msg = formatFetchError(state.lastErr ?? new Error("no backend"), state.lastTimeoutMs);
  const kindNote =
    cls.kind === "auth"
      ? " (auth: the provider rejected this credential)"
      : cls.kind === "quota" || cls.kind === "keyless-exhaustion"
        ? " (quota/cost limit exhausted)"
        : cls.kind === "rate-limit"
          ? " (rate-limit)"
          : "";
  const hint = state.explicitProvider
    ? " Fix the credential/quota, change webSearch.provider, or use web_fetch with a direct URL; explicit provider mode never performs hidden fallback."
    : backend.provider === "duckduckgo"
      ? " DuckDuckGo HTML search is often blocked; set BRAVE_API_KEY / SERPER_API_KEY, configure webSearch.provider=custom, or web_fetch a known URL."
      : " Try web_fetch with a direct URL, or pin another webSearch.provider.";
  annotateSearchSpan(ctx, state, backend, cls.kind);
  return {
    content: `${searchPolicyLines(state, backend).join("\n")}\nweb_search (${backend.provider}) failed: ${msg}${kindNote}.${hint}`,
    isError: true,
    structuredContent: {
      results: [],
      search: buildSearchMeta(state, backend, { errorKind: cls.kind }),
    },
  };
}

export const webSearchTool: ToolDef<typeof schema> = {
  name: "web_search",
  exposure: "deferred",
  description:
    "Web search → markdown-linked titles/URLs/snippets; follow up with `web_fetch` for page body. " +
    "Prefer for current docs/errors over training data. Default backend is a keyless structured-search pool with HTML fallback. " +
    "Results are auto-anchored to the query's language (a Chinese query returns Chinese-language results); " +
    "configure webSearch.language/region/freshness to override. " +
    "Use allowed_domains / blocked_domains to restrict sources. " +
    "When answering from search results you MUST cite with markdown hyperlinks " +
    "([title](url)) next to claims and include a Sources section — never dump bare URLs. " +
    "Include the current year in queries about recent docs/events.",
  inputSchema: schema,
  outputSchema,
  permission: "network",
  permissionDomain: { kind: "content" },
  // Each provider attempt carries its own 20s budget; the deterministic
  // fallback chain multiplies that in the worst case. 120s bounds the chain
  // with margin while a healthy path answers in one attempt.
  timeoutMs: 120_000,
  // The query leaves the machine for the configured provider(s). When the
  // whole chain resolves to built-in provider endpoints the target is
  // pre-approved as a product capability; a custom template or endpoint
  // override drops the marker and the tool-level grant answers the ask.
  networkTarget(_input, cfg) {
    const hosts = webSearchHosts(cfg?.webSearch);
    if (hosts.length === 0) return undefined;
    return {
      hosts,
      kind: "search",
      method: "GET",
      builtinOnly: hosts.every(isBuiltinSearchHost),
    };
  },
  async execute(input, ctx) {
    ctx.signal?.throwIfAborted();
    const backends = listAutoSearchBackends(ctx.config?.webSearch);
    const locale = resolveSearchLocale(input.query, ctx.config?.webSearch, {
      language: input.language,
      region: input.region,
      freshness: input.freshness,
    });
    const max = input.max_results ?? 8;
    const allowed = [...(ctx.config?.webSearch?.allowedDomains ?? []), ...(input.allowed_domains ?? [])];
    const blocked = [...(ctx.config?.webSearch?.blockedDomains ?? []), ...(input.blocked_domains ?? [])];
    const cleanupAttempt: AttemptCleanup = { current: undefined };

    try {
      const state = await runSearchAttempts({
        input,
        ctx,
        backends,
        max,
        locale,
        cleanupAttempt,
      });
      if (state.lastErr || !state.used) {
        return formatSearchFailureResponse(ctx, state);
      }
      const used = state.used;
      const hits = filterSearchHitsByDomain(state.hits, allowed, blocked).slice(0, max);
      if (hits.length === 0) {
        annotateSearchSpan(ctx, state, used);
        return {
          content: `${searchPolicyLines(state, used).join("\n")}\nno results for "${input.query}".`,
          structuredContent: {
            results: [],
            search: buildSearchMeta(state, used),
          },
        };
      }
      const langRegion = [locale.language, locale.region].filter(Boolean).join("-");
      const locTag = [langRegion, locale.freshness].filter(Boolean).join(", ");
      const body = formatSearchResultsForModel(input.query, hits, {
        via: used.provider === "duckduckgo" ? undefined : (used.engineId ?? used.provider),
        localeTag: locTag || undefined,
      });
      annotateSearchSpan(ctx, state, used);
      return {
        content: sanitizeUntrustedMcpText(`${searchPolicyLines(state, used).join("\n")}\n${body}`),
        structuredContent: {
          results: hits,
          search: buildSearchMeta(state, used),
        },
      };
    } finally {
      cleanupAttempt.current?.();
    }
  },
};

import type { CustomSearchTemplate, WebSearchConfig, WebSearchProvider } from "@codepilot/contracts/config.js";
import type { SearchLocale } from "./types.js";

/** Conventional env var holding each backend's API key. */
const ENV_KEY: Record<"exa" | "tavily" | "parallel" | "firecrawl" | "brave" | "serper" | "google", string> = {
  exa: "EXA_API_KEY",
  tavily: "TAVILY_API_KEY",
  parallel: "PARALLEL_API_KEY",
  firecrawl: "FIRECRAWL_API_KEY",
  brave: "BRAVE_API_KEY",
  serper: "SERPER_API_KEY",
  google: "GOOGLE_API_KEY",
};

/** Resolve the backend + credentials from config and env. */
export function resolveSearchBackend(
  cfg: WebSearchConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): {
  provider: WebSearchProvider;
  apiKey?: string | undefined;
  cx?: string | undefined;
  endpoint?: string | undefined;
  engineId?: string | undefined;
  env?: Record<string, string> | undefined;
  custom?: CustomSearchTemplate | undefined;
} {
  // Explicit provider wins; its key comes from config or the conventional env.
  if (cfg?.provider) {
    if (cfg.provider === "custom") {
      return {
        provider: "custom",
        apiKey: cfg.apiKey,
        endpoint: cfg.endpoint,
        engineId: cfg.engineId,
        env: cfg.env,
        custom: cfg.custom,
      };
    }
    const apiKey = cfg.apiKey ?? (cfg.provider === "duckduckgo" ? undefined : env[ENV_KEY[cfg.provider]]);
    return {
      provider: cfg.provider,
      apiKey,
      cx: cfg.cx ?? env.GOOGLE_CSE_ID,
      endpoint: cfg.endpoint,
    };
  }
  // Auto: report the first provider in the configured deterministic chain.
  return listAutoSearchBackends(cfg, env)[0] ?? { provider: "duckduckgo" };
}

export type ResolvedSearchBackend = ReturnType<typeof resolveSearchBackend>;

/** Where the user checks or fixes the credential when a keyed backend reports
 * an auth failure in auto mode: the conventional env var, or the custom
 * template's env bindings for `custom`. Auto mode only reads credentials from
 * the environment — the one exception is a bare `webSearch.apiKey`, which is
 * legacy shorthand for Brave when no custom template owns it. Returns
 * undefined for keyless-only providers, which carry no credential. */
export function searchCredentialHint(provider: WebSearchProvider): string | undefined {
  if (provider === "duckduckgo") return undefined;
  if (provider === "custom") return "webSearch.env / webSearch.apiKey";
  const envVar = ENV_KEY[provider];
  const suffix = provider === "google" ? " + GOOGLE_CSE_ID" : "";
  return provider === "brave" ? `${envVar} or webSearch.apiKey` : `${envVar}${suffix}`;
}

/** Display-safe projection of the resolved backend for session headers:
 * which backend answers, whether resolution was explicit or the auto
 * fallback chain (whose head is a starting point, not a guarantee), whether
 * credentials resolved, and the catalog engine id for custom backends.
 * Credential material itself is never projected — `keyed` is a boolean. */
export function describeSearchBackend(
  cfg: WebSearchConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): {
  backend: WebSearchProvider;
  mode: "auto" | "explicit";
  keyed: boolean;
  engineId?: string | undefined;
} {
  const resolved = resolveSearchBackend(cfg, env);
  const out: {
    backend: WebSearchProvider;
    mode: "auto" | "explicit";
    keyed: boolean;
    engineId?: string | undefined;
  } = {
    backend: resolved.provider,
    mode: cfg?.provider ? "explicit" : "auto",
    keyed: resolved.apiKey !== undefined && resolved.apiKey.length > 0,
  };
  if (resolved.engineId) out.engineId = resolved.engineId;
  return out;
}

function keyedSearchBackends(cfg: WebSearchConfig | undefined, env: NodeJS.ProcessEnv): ResolvedSearchBackend[] {
  const out: ResolvedSearchBackend[] = [];
  // A bare config key is legacy shorthand for Brave only when no custom
  // template owns it. When `custom` is present the same field fills `${ENV}`
  // placeholders in that template and must never be copied to a third-party
  // provider the user did not name.
  const configKeyIsBrave = Boolean(cfg?.apiKey && !cfg.custom?.url);
  if (configKeyIsBrave || env.BRAVE_API_KEY) {
    out.push({
      provider: "brave",
      apiKey: (configKeyIsBrave ? cfg?.apiKey : undefined) ?? env.BRAVE_API_KEY,
      endpoint: cfg?.endpoint,
    });
  }
  if (env.SERPER_API_KEY) out.push({ provider: "serper", apiKey: env.SERPER_API_KEY });
  if (env.GOOGLE_API_KEY && env.GOOGLE_CSE_ID) {
    out.push({
      provider: "google",
      apiKey: env.GOOGLE_API_KEY,
      cx: env.GOOGLE_CSE_ID,
    });
  }
  // These providers are useful without credentials too, so keyed entries are
  // deduplicated against the keyless pool below. Keeping them in the keyed
  // layer preserves their position in `keyed-first` mode.
  for (const provider of ["exa", "tavily", "parallel", "firecrawl"] as const) {
    const key = env[ENV_KEY[provider]];
    if (key) out.push({ provider, apiKey: key });
  }
  return out;
}

function configuredCustomSearchBackend(cfg: WebSearchConfig | undefined): ResolvedSearchBackend | undefined {
  if (!cfg?.custom?.url) return undefined;
  return {
    provider: "custom",
    apiKey: cfg.apiKey,
    endpoint: cfg.endpoint,
    engineId: cfg.engineId,
    env: cfg.env,
    custom: cfg.custom,
  };
}

function keylessApiSearchBackends(env: NodeJS.ProcessEnv): ResolvedSearchBackend[] {
  return (["exa", "tavily", "parallel", "firecrawl"] as const).map((provider) => ({
    provider,
    apiKey: env[ENV_KEY[provider]],
  }));
}

/**
 * Auto-mode fallback chain (explicit `webSearch.provider` skips this).
 * `free-first` is the default: structured keyless search APIs → custom (when
 * configured) → keyed providers → DuckDuckGo/Bing HTML. `keyed-first` tries
 * credential-backed providers first, then the custom endpoint and the keyless
 * APIs. HTML scraping is unstructured, frequently blocked, and carries no
 * machine-readable evidence, so both strategies keep it strictly last: every
 * structured lane is preferred, and scraping only runs when nothing else can.
 */
export function listAutoSearchBackends(cfg: WebSearchConfig | undefined, env: NodeJS.ProcessEnv = process.env): ResolvedSearchBackend[] {
  if (cfg?.provider) return [resolveSearchBackend(cfg, env)];
  const keyed = keyedSearchBackends(cfg, env);
  const keylessApis = keylessApiSearchBackends(env);
  const htmlFallback: ResolvedSearchBackend = { provider: "duckduckgo" };
  const custom = configuredCustomSearchBackend(cfg);
  const customLayer = custom ? [custom] : [];
  const ordered =
    cfg?.strategy === "keyed-first" ? [...keyed, ...customLayer, ...keylessApis, htmlFallback] : [...keylessApis, ...customLayer, ...keyed, htmlFallback];
  const out: ResolvedSearchBackend[] = [];
  const seen = new Set<string>();
  for (const backend of ordered) {
    const key = `${backend.provider}:${backend.apiKey ?? ""}:${backend.cx ?? ""}:${backend.endpoint ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(backend);
  }
  return out.length > 0 ? out : [htmlFallback];
}

/** True when an error looks like auth / rate-limit / server fault worth trying next backend. */
export function isRetriableSearchError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(401|403|429|500|502|503|504)\b|rate.?limit|unauthorized|forbidden|quota/i.test(msg);
}

/** Default endpoint host(s) of each built-in provider (see providers/*.ts).
 * The DuckDuckGo provider falls back to Bing's HTML page, so both may see the query. */
const PROVIDER_HOSTS: Record<Exclude<WebSearchProvider, "custom">, readonly string[]> = {
  brave: ["api.search.brave.com"],
  serper: ["google.serper.dev"],
  google: ["www.googleapis.com"],
  duckduckgo: ["html.duckduckgo.com", "www.bing.com"],
  exa: ["mcp.exa.ai"],
  tavily: ["api.tavily.com"],
  parallel: ["mcp.parallel.ai"],
  firecrawl: ["mcp.firecrawl.dev"],
};

/** The closed inventory of built-in provider endpoint hosts, flattened. */
const BUILTIN_SEARCH_HOSTS: ReadonlySet<string> = new Set(Object.values(PROVIDER_HOSTS).flat());

/** True when `host` is a built-in provider endpoint shipped with the binary —
 * never a custom template or endpoint override (those resolve to their own
 * authority and fail this test even when they front a built-in provider). */
export function isBuiltinSearchHost(host: string): boolean {
  return BUILTIN_SEARCH_HOSTS.has(host.trim().toLowerCase());
}

function httpHost(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
    return u.hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

/** Hosts one backend sends the query to (an `endpoint` override wins). For a
 * custom template only the URL authority matters: `${ENV}` there is filled
 * from env / `webSearch.env`; an unresolved or still-templated authority
 * yields [] (→ ask without a domain grant). */
export function searchBackendHosts(backend: ResolvedSearchBackend, env: NodeJS.ProcessEnv = process.env): string[] {
  if (backend.provider === "custom") {
    const tpl = backend.custom?.url ?? backend.endpoint ?? "";
    const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)/i.exec(tpl);
    if (!m) return [];
    let unresolved = false;
    const authority = m[2]!.replace(/\$\{([A-Z0-9_]+)\}/gi, (_m, n: string) => {
      const v = env[n] ?? backend.env?.[n];
      if (!v) unresolved = true;
      return v ?? "";
    });
    if (unresolved || /[{}]/.test(authority)) return [];
    const host = httpHost(`${m[1]}${authority}/`);
    return host ? [host] : [];
  }
  const override = httpHost(backend.endpoint);
  if (override) return [override];
  return [...PROVIDER_HOSTS[backend.provider]];
}

/** Every host a `web_search` call may send the query to: the primary
 * provider first, then the auto-mode fallbacks, deduplicated. */
export function webSearchHosts(cfg: WebSearchConfig | undefined, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const b of listAutoSearchBackends(cfg, env)) {
    for (const h of searchBackendHosts(b, env)) if (!out.includes(h)) out.push(h);
  }
  return out;
}

export interface SearchProviderMetadata {
  costModel: "keyless" | "free-tier" | "byo-key" | "paid" | "custom" | "unknown";
  privacyHosts: string[];
  needsKey: boolean;
  signupUrl?: string | undefined;
  dataRetentionNote?: string | undefined;
}

/** Static, conservative cost/privacy metadata. Unknowns stay unknown rather
 * than inventing provider terms; endpoint overrides inherit the selected
 * provider implementation but expose the override host as the privacy host. */
export function searchProviderMetadata(backend: ResolvedSearchBackend, env: NodeJS.ProcessEnv = process.env): SearchProviderMetadata {
  const privacyHosts = searchBackendHosts(backend, env);
  switch (backend.provider) {
    case "duckduckgo":
      return {
        costModel: "keyless",
        privacyHosts,
        needsKey: false,
        dataRetentionNote: "keyless HTML search; query is sent to the listed host(s)",
      };
    case "exa":
    case "tavily":
    case "parallel":
    case "firecrawl":
      return {
        costModel: backend.apiKey ? "byo-key" : "keyless",
        privacyHosts,
        needsKey: false,
        signupUrl: {
          exa: "https://exa.ai",
          tavily: "https://www.tavily.com",
          parallel: "https://parallel.ai",
          firecrawl: "https://www.firecrawl.dev",
        }[backend.provider],
        dataRetentionNote: "hosted structured-search API with a limited keyless lane; query is sent upstream",
      };
    case "brave":
      return {
        costModel: "free-tier",
        privacyHosts,
        needsKey: true,
        signupUrl: "https://brave.com/search/api",
      };
    case "serper":
      return {
        costModel: "free-tier",
        privacyHosts,
        needsKey: true,
        signupUrl: "https://serper.dev",
      };
    case "google":
      return {
        costModel: "free-tier",
        privacyHosts,
        needsKey: true,
        signupUrl: "https://programmablesearchengine.google.com/",
      };
    case "custom":
      return {
        costModel: "custom",
        privacyHosts,
        needsKey: Boolean(backend.apiKey),
      };
    default:
      return { costModel: "unknown", privacyHosts, needsKey: false };
  }
}

/**
 * Decide the effective locale for a query, with a three-tier priority:
 *   per-call `overrides` (tool input) > `webSearch` config > script auto-detect.
 */
export function resolveSearchLocale(
  query: string,
  cfg: WebSearchConfig | undefined,
  overrides?: {
    language?: string | undefined;
    region?: string | undefined;
    freshness?: SearchLocale["freshness"] | undefined;
  },
): SearchLocale {
  const freshness = overrides?.freshness ?? cfg?.freshness;
  const explicitLang = overrides?.language ?? cfg?.language;
  const explicitRegion = overrides?.region ?? cfg?.region;
  if (explicitLang || explicitRegion) {
    return { language: explicitLang, region: explicitRegion, freshness };
  }
  // Kana/Hangul before Han: Japanese/Korean often mix kanji.
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(query)) return { language: "ja", region: "jp", freshness };
  if (/\p{Script=Hangul}/u.test(query)) return { language: "ko", region: "kr", freshness };
  if (/\p{Script=Han}/u.test(query)) return { language: "zh", region: "cn", freshness };
  return { freshness };
}

/** Google CSE `dateRestrict` token. */
export function googleDateRestrict(f: SearchLocale["freshness"]): string | undefined {
  switch (f) {
    case "day":
      return "d1";
    case "week":
      return "w1";
    case "month":
      return "m1";
    case "year":
      return "y1";
    default:
      return undefined;
  }
}

/** Serper/Google `tbs` recency token. */
export function serperTbs(f: SearchLocale["freshness"]): string | undefined {
  switch (f) {
    case "day":
      return "qdr:d";
    case "week":
      return "qdr:w";
    case "month":
      return "qdr:m";
    case "year":
      return "qdr:y";
    default:
      return undefined;
  }
}

/** Brave `freshness` token (p = past). */
export function braveFreshness(f: SearchLocale["freshness"]): string | undefined {
  switch (f) {
    case "day":
      return "pd";
    case "week":
      return "pw";
    case "month":
      return "pm";
    case "year":
      return "py";
    default:
      return undefined;
  }
}

/** DuckDuckGo/Bing HTML `df` recency token. */
export function htmlDf(f: SearchLocale["freshness"]): string | undefined {
  switch (f) {
    case "day":
      return "d";
    case "week":
      return "w";
    case "month":
      return "m";
    case "year":
      return "y";
    default:
      return undefined;
  }
}

/** DuckDuckGo `kl` region-language token, e.g. `cn-zh`. */
export function ddgKl(loc: SearchLocale): string | undefined {
  if (loc.region && loc.language) return `${loc.region.toLowerCase()}-${loc.language.toLowerCase()}`;
  if (loc.language) return `wt-${loc.language.toLowerCase()}`;
  return undefined;
}

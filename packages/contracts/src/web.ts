// Web capability configs: fetch SSRF policy, image generation endpoint,
// and search backend templates.

export interface WebFetchConfig {
  /** Hard allowlist of fetchable domains, matched by suffix (e.g. `github.com`
   * also matches `api.github.com`). When non-empty, a domain not on the list is
   * refused. When omitted/empty, every non-blocked domain is allowed. */
  allowedDomains?: string[] | undefined;
  /** Domains always denied, matched by suffix (overrides allowedDomains). */
  blockedDomains?: string[] | undefined;
  /** Cache TTL in minutes (default 15; set 0 to disable caching). */
  cacheTtlMinutes?: number | undefined;
  /**
   * When true, allow fetches whose DNS resolves to loopback / RFC1918 /
   * link-local / ULA. Default false (SSRF gate). Residual DNS-rebinding after
   * the preflight lookup is accepted without a network proxy.
   */
  allowLocal?: boolean | undefined;
}

/** image_gen configuration. Points at any OpenAI-images-compatible endpoint
 * (OpenAI `gpt-image-1`, or a compatible gateway) with its own key, kept
 * separate from the chat provider since image generation uses a different
 * model and often a different account. */
export interface ImageGenConfig {
  /** Base URL of the images API, e.g. `https://api.openai.com/v1`. Required
   * to enable the tool. The tool POSTs to `${baseURL}/images/generations`
   * (and `/images/edits` for image-to-image). */
  baseURL?: string | undefined;
  /** API key for the images endpoint. Supports `${ENV}` interpolation.
   * Required to enable the tool. */
  apiKey?: string | undefined;
  /** Image model id (default `gpt-image-1`). */
  model?: string | undefined;
  /** Explicit off switch even when baseURL/apiKey are present (default on). */
  enabled?: boolean | undefined;
}

/** Which search backend `web_search` uses. */
export type WebSearchProvider = "duckduckgo" | "exa" | "tavily" | "parallel" | "firecrawl" | "brave" | "serper" | "google" | "custom";

/**
 * A user-defined HTTP search backend. URL/headers/body support `{query}`/`{max}`/
 * `{language}`/`{region}` placeholders + `${ENV}` interpolation; the JSON response
 * is mapped to hits via `resultsPath` + `fields`. Any JSON search API works.
 */
export interface CustomSearchTemplate {
  /** HTTP method. Default `GET`. */
  method?: "GET" | "POST" | undefined;
  /** Request URL. Placeholders are URL-encoded. e.g.
   * `https://api.example.com/search?q={query}&n={max}`. */
  url: string;
  /** Request headers; values support `${ENV}` and placeholders. */
  headers?: Record<string, string> | undefined;
  /** Request body for POST; a JSON string with placeholders (NOT URL-encoded
   * inside JSON) or any raw string. Ignored for GET. */
  body?: string | undefined;
  /** Dot-path to the results array in the JSON response, e.g. `data.items`.
   * Omit when the response is itself an array. */
  resultsPath?: string | undefined;
  /** Which fields of each result hold the title / url / snippet. Each is a
   * dot-path relative to a result object. Defaults: `title` / `url` /
   * `snippet`. */
  fields?:
    | {
        title?: string | undefined;
        url?: string | undefined;
        snippet?: string | undefined;
      }
    | undefined;
}

export interface WebSearchConfig {
  /** Search backend. Defaults to auto mode: a deterministic provider chain
   * with health cooldowns. Explicitly setting a provider disables fallback. */
  provider?: WebSearchProvider | undefined;
  /** Auto-mode provider ordering. `free-first` (default) tries structured keyless
   * search APIs, then a configured custom endpoint, then keyed providers;
   * `keyed-first` tries credential-backed providers first, then a configured
   * custom endpoint, then the keyless lanes. Both strategies keep the
   * DuckDuckGo/Bing HTML fallback strictly last: scraping is unstructured and
   * frequently blocked, so it only runs when every structured lane is exhausted.
   * Explicit `provider` ignores this setting because fallback is disabled. */
  strategy?: "free-first" | "keyed-first" | undefined;
  /** API key for the chosen backend. Supports `${ENV}` interpolation.
   * When omitted, the tool falls back to the provider's conventional env
   * var (BRAVE_API_KEY / SERPER_API_KEY / GOOGLE_API_KEY). Unused by
   * DuckDuckGo. For `custom` / catalog engines, fills any unset `${ENV}`
   * placeholder in the HTTP template. */
  apiKey?: string | undefined;
  /** Google Programmable Search Engine id (`cx`). Required for the
   * `google` backend; falls back to the GOOGLE_CSE_ID env var. */
  cx?: string | undefined;
  /** Override the backend endpoint (advanced / self-hosted gateways). */
  endpoint?: string | undefined;
  /** Catalog engine id when `provider` is `custom` (e.g. `tavily`, `bocha`,
   * `searxng`). Lets settings round-trip the picker without matching on URL. */
  engineId?: string | undefined;
  /** Values for `${ENV}` placeholders in `custom` templates (e.g.
   * `{ SEARXNG_URL: "https://searx.example" }`). Process env wins when set;
   * otherwise these; otherwise `apiKey` as a last-resort fill for any
   * remaining placeholder. */
  env?: Record<string, string> | undefined;
  /** Preferred result language (ISO-639-1, e.g. `zh`/`en`/`ja`). When omitted,
   * auto-detected from the query (CJK vs. Latin). Mapped to each backend's native
   * param (DDG `kl`, Bing `setlang`, Brave `search_lang`, Google `lr`/`hl`). */
  language?: string | undefined;
  /** Preferred result region/country as an ISO-3166-1 alpha-2 code (e.g.
   * `cn`, `us`, `jp`). When omitted, inferred alongside `language`. Mapped to
   * DDG `kl`, Bing `cc`, Brave `country`, Google `gl`, Serper `gl`. */
  region?: string | undefined;
  /** Restrict results by recency: `day` | `week` | `month` | `year`. Mapped
   * to Brave `freshness`, Google `dateRestrict`, Serper `tbs`, DDG/Bing `df`.
   * When omitted, no recency filter is applied. */
  freshness?: "day" | "week" | "month" | "year" | undefined;
  /** Only keep results whose host matches one of these domains (exact or
   * subdomain). Merged with per-call `allowed_domains` on the tool. */
  allowedDomains?: string[] | undefined;
  /** Drop results whose host matches one of these domains. Merged with
   * per-call `blocked_domains` on the tool. */
  blockedDomains?: string[] | undefined;
  /** HTTP template for the `custom` backend (provider: "custom"). Required
   * when provider is `custom`; ignored otherwise. Catalog engines write
   * their template here; a free-form custom engine edits it directly. */
  custom?: CustomSearchTemplate | undefined;
}

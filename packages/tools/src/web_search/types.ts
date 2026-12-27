/** Shared types + constants for the web_search tool. */

export const SEARCH_TIMEOUT_MS = 20_000;

export const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " + "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export type SearchErrorKind = "auth" | "quota" | "keyless-exhaustion" | "rate-limit" | "server" | "network" | "config" | "unknown";

/** HTTP/network failure with machine-readable status class. `status` is kept
 * off the message shape so older string matching still works. `mcpToolError`
 * marks a syntactically successful MCP response whose tool payload reported
 * `isError` — the endpoint itself was reachable, but the service declined the
 * search (most often exhausted keyless quota or account credits). */
export class SearchProviderError extends Error {
  status?: number | undefined;
  retryAfterMs?: number | undefined;
  mcpToolError?: boolean | undefined;
  constructor(
    message: string,
    opts?: {
      status?: number | undefined;
      retryAfterMs?: number | undefined;
      mcpToolError?: boolean | undefined;
    },
  ) {
    super(message);
    this.name = "SearchProviderError";
    this.status = opts?.status;
    this.retryAfterMs = opts?.retryAfterMs;
    this.mcpToolError = opts?.mcpToolError;
  }
}

function retryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

export function httpSearchError(res: Response): SearchProviderError {
  return new SearchProviderError(`HTTP ${res.status}`, {
    status: res.status,
    retryAfterMs: retryAfterMs(res.headers?.get?.("retry-after") ?? null),
  });
}

export function classifySearchError(err: unknown): {
  kind: SearchErrorKind;
  status?: number | undefined;
  retryAfterMs?: number | undefined;
} {
  const status = err instanceof SearchProviderError ? err.status : undefined;
  const retryAfterMs = err instanceof SearchProviderError ? err.retryAfterMs : undefined;
  const msg = err instanceof Error ? err.message : String(err);
  const code = status ?? Number(/\b(401|402|403|429|500|502|503|504)\b/.exec(msg)?.[1]);
  if (code === 401 || code === 403 || /unauthorized|forbidden|invalid api key|bad key/i.test(msg)) {
    return { kind: "auth", status: code, retryAfterMs };
  }
  if (code === 402 || /quota|insufficient credits|payment required|keyless exhaustion/i.test(msg)) {
    return { kind: "quota", status: code, retryAfterMs };
  }
  if (code === 429 || /rate.?limit/i.test(msg)) return { kind: "rate-limit", status: code, retryAfterMs };
  if ((code !== undefined && code >= 500 && code <= 504) || /\b5xx\b/i.test(msg)) {
    return { kind: "server", status: code, retryAfterMs };
  }
  if (/missing API key|missing CSE id|missing webSearch\.custom/i.test(msg)) {
    return { kind: "config", status: code, retryAfterMs };
  }
  if ((err instanceof Error && err.name === "AbortError") || /fetch failed|timeout|timed out|network|ECONN|ENOTFOUND|EAI_AGAIN/i.test(msg)) {
    return { kind: "network", status: code, retryAfterMs };
  }
  return { kind: "unknown", status: code, retryAfterMs };
}

/** Resolved search locale: ISO-639-1 language + ISO-3166-1 region + optional recency. */
export interface SearchLocale {
  language?: string | undefined;
  region?: string | undefined;
  freshness?: "day" | "week" | "month" | "year" | undefined;
}

/** Unwrap undici's opaque "fetch failed" into the underlying cause. */
export function formatFetchError(err: unknown, timeoutMs: number): string {
  const e = err as Error & { cause?: Error | undefined };
  if (e?.name === "AbortError") return `timed out after ${timeoutMs}ms`;
  const cause = e?.cause?.message ?? (typeof e?.cause === "string" ? e.cause : undefined);
  const base = e?.message ?? String(err);
  return cause && cause !== base ? `${base} (${cause})` : base;
}

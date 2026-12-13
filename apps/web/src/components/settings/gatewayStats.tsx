/**
 * Gateway protocol presets and usage-stats aggregation. Split from
 * GatewaySection.tsx in the grandfathered-file decomposition — pure data and pure functions.
 */

import { t } from "../../i18n.js";
import type {
  GatewayStatsBucket,
} from "../../protocol/clientGateway.js";

export const WINDOWS = [1, 7, 14, 30] as const;

/**
 * Wire dialects the endpoint answers. Picking one changes only the example
 * below — the gateway reads the dialect off the request body, so each of these
 * URLs serves every body and `/v1/gateway` serves all of them at once.
 */
export interface ProtocolPreset {
  id: "openai-chat" | "openai-responses" | "anthropic";
  label: string;
  path: string;
  /** Headers a client must send, given its token. */
  headers: (key: string) => string[];
  body: (model: string) => string;
}

export const PROTOCOLS: ProtocolPreset[] = [
  {
    id: "openai-chat",
    label: "OpenAI Chat Completions",
    path: "/v1/chat/completions",
    headers: (key) => [`Authorization: Bearer ${key}`, "Content-Type: application/json"],
    body: (model) => `{"model":"${model}","messages":[{"role":"user","content":"hi"}]}`,
  },
  {
    id: "openai-responses",
    label: "OpenAI Responses",
    path: "/v1/responses",
    headers: (key) => [`Authorization: Bearer ${key}`, "Content-Type: application/json"],
    body: (model) => `{"model":"${model}","input":"hi"}`,
  },
  {
    id: "anthropic",
    label: "Anthropic Messages",
    path: "/v1/messages",
    headers: (key) => [
      `x-api-key: ${key}`,
      "anthropic-version: 2023-06-01",
      "Content-Type: application/json",
    ],
    body: (model) =>
      `{"model":"${model}","max_tokens":1024,"messages":[{"role":"user","content":"hi"}]}`,
  },
];

/** Token lifetimes offered at mint; 0 is the default and means "never". */
export const TOKEN_LIFETIMES = [0, 7, 30, 90, 365] as const;

export type Agg = {
  requests: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
};

export function emptyAgg(): Agg {
  return { requests: 0, failed: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0 };
}

export function addBucket(into: Agg, b: GatewayStatsBucket): void {
  into.requests += b.requests;
  into.failed += b.failed;
  into.inputTokens += b.inputTokens;
  into.outputTokens += b.outputTokens;
  into.totalTokens += b.totalTokens;
  into.cacheReadTokens += b.cacheReadTokens;
}

/** Group buckets by one dimension, biggest traffic first. */
export function groupBy(
  buckets: GatewayStatsBucket[],
  key: (b: GatewayStatsBucket) => string,
): { name: string; agg: Agg }[] {
  const map = new Map<string, Agg>();
  for (const b of buckets) {
    const k = key(b);
    let agg = map.get(k);
    if (!agg) {
      agg = emptyAgg();
      map.set(k, agg);
    }
    addBucket(agg, b);
  }
  return [...map.entries()]
    .map(([name, agg]) => ({ name, agg }))
    .sort((a, b) => b.agg.totalTokens - a.agg.totalTokens);
}

export function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

/** Whether a token's ISO expiry has already passed; no expiry never expires. */
export function expired(expiresAt: string | undefined): boolean {
  if (!expiresAt) return false;
  const at = Date.parse(expiresAt);
  return Number.isFinite(at) && at <= Date.now();
}

export function num(v: number): string {
  return v.toLocaleString();
}

/** 12_345 → 12.3k, so a KPI tile never grows a second line. */
export function compact(v: number): string {
  if (v < 1000) return String(v);
  if (v < 1_000_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)}k`;
  return `${(v / 1_000_000).toFixed(1)}M`;
}

export function StatsTable({ title, rows }: { title: string; rows: { name: string; agg: Agg }[] }): React.ReactElement {
  return (
    <div>
      <div className="cp-eyebrow">{title}</div>
      <div className="mt-1 overflow-hidden rounded-lg border border-[var(--color-edge-subtle)]">
        <div className="grid grid-cols-[minmax(0,1fr)_52px_52px_64px] gap-2 bg-[var(--color-surface-sunken)] px-2.5 py-1 text-[10px] uppercase tracking-wide text-[var(--color-ink-faint)]">
          <span className="truncate">{t("Name")}</span>
          <span className="text-right">{t("Requests")}</span>
          <span className="text-right">{t("Success")}</span>
          <span className="text-right">{t("Total tokens")}</span>
        </div>
        {rows.length === 0 ? (
          <div className="px-2.5 py-1.5 text-[12px] text-[var(--color-ink-dim)]">{t("No traffic.")}</div>
        ) : (
          rows.map((r) => (
            <div
              key={r.name}
              className="grid grid-cols-[minmax(0,1fr)_52px_52px_64px] gap-2 border-t border-[var(--color-edge-subtle)] px-2.5 py-1 text-[11px] transition-colors hover:bg-[var(--color-surface-hover)]"
            >
              <span className="truncate font-mono text-[var(--color-ink)]" title={r.name}>
                {r.name}
              </span>
              <span className="text-right font-mono tabular-nums text-[var(--color-ink-dim)]">
                {num(r.agg.requests)}
              </span>
              <span className="text-right font-mono tabular-nums text-[var(--color-ink-dim)]">
                {pct(r.agg.requests === 0 ? 0 : 1 - r.agg.failed / r.agg.requests)}
              </span>
              <span className="text-right font-mono tabular-nums text-[var(--color-ink-dim)]">
                {compact(r.agg.totalTokens)}
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}

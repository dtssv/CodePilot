/**
 * Settings → 模型网关.
 *
 * The gateway is not configured separately: it exposes exactly the models that
 * are already set up under `providers`, on one path that serves all three wire
 * dialects. So this panel is a switch + the live endpoint URL + the model list
 * (read-only, straight from config) + access tokens + usage stats.
 *
 * Tokens stay readable after mint: the plaintext is retained encrypted at rest
 * and read back over `gateway/tokenReveal`, so a token can be copied at any
 * time instead of only in the mint toast.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { t } from "../../i18n.js";
import type { Codepilot } from "../../state/useCodepilot.js";
import type {
  GatewayInfo,
  GatewayModelInfo,
  GatewayStats,
  GatewayStatsBucket,
  GatewayTokenInfo,
} from "../../protocol/clientGateway.js";
import { XIcon } from "../Icons.js";
import { resolveServeUrl } from "./helpers.js";

const WINDOWS = [1, 7, 14, 30] as const;

/**
 * Wire dialects the endpoint answers. Picking one changes only the example
 * below — the gateway reads the dialect off the request body, so each of these
 * URLs serves every body and `/v1/gateway` serves all of them at once.
 */
interface ProtocolPreset {
  id: "openai-chat" | "openai-responses" | "anthropic";
  label: string;
  path: string;
  /** Headers a client must send, given its token. */
  headers: (key: string) => string[];
  body: (model: string) => string;
}

const PROTOCOLS: ProtocolPreset[] = [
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
const TOKEN_LIFETIMES = [0, 7, 30, 90, 365] as const;

type Agg = {
  requests: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
};

function emptyAgg(): Agg {
  return { requests: 0, failed: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0 };
}

function addBucket(into: Agg, b: GatewayStatsBucket): void {
  into.requests += b.requests;
  into.failed += b.failed;
  into.inputTokens += b.inputTokens;
  into.outputTokens += b.outputTokens;
  into.totalTokens += b.totalTokens;
  into.cacheReadTokens += b.cacheReadTokens;
}

/** Group buckets by one dimension, biggest traffic first. */
function groupBy(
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

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

/** Whether a token's ISO expiry has already passed; no expiry never expires. */
function expired(expiresAt: string | undefined): boolean {
  if (!expiresAt) return false;
  const at = Date.parse(expiresAt);
  return Number.isFinite(at) && at <= Date.now();
}

function num(v: number): string {
  return v.toLocaleString();
}

/** 12_345 → 12.3k, so a KPI tile never grows a second line. */
function compact(v: number): string {
  if (v < 1000) return String(v);
  if (v < 1_000_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)}k`;
  return `${(v / 1_000_000).toFixed(1)}M`;
}

export function GatewaySection({ cp }: { cp: Codepilot }): React.ReactElement {
  // `useCodepilot()` builds a fresh object every render, so `cp` is never a
  // stable dep — an effect keyed on it re-fires each render and loops forever.
  // `client` is the stable handle; depend on that instead.
  const client = cp.client;
  const [info, setInfo] = useState<GatewayInfo | null>(null);
  const [draft, setDraft] = useState<GatewayInfo | null>(null);
  const [stats, setStats] = useState<GatewayStats | null>(null);
  const [days, setDays] = useState<number>(7);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string>();
  /** Model picked in the dropdown; empty means "show the first configured one". */
  const [selectedId, setSelectedId] = useState("");
  /** id → plaintext, read back from the encrypted store on load. */
  const [plaintext, setPlaintext] = useState<Record<string, string>>({});
  /** Dialect the example below speaks; the endpoint itself serves all of them. */
  const [protocolId, setProtocolId] = useState<ProtocolPreset["id"]>("openai-chat");
  /** Mint dialog: the name and lifetime are picked before the token exists. */
  const [mintOpen, setMintOpen] = useState(false);
  const [mintLabel, setMintLabel] = useState("");
  const [mintDays, setMintDays] = useState<number>(0);

  const flashCopied = useCallback((key: string): void => {
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? undefined : cur)), 1500);
  }, []);

  const copy = useCallback(
    async (key: string, text: string): Promise<void> => {
      try {
        await navigator.clipboard.writeText(text);
        flashCopied(key);
      } catch {
        /* clipboard blocked — the field stays selectable */
      }
    },
    [flashCopied],
  );

  /** Pull each retained token's plaintext so the panel can show it any time. */
  const loadPlaintext = useCallback(
    async (tokens: GatewayTokenInfo[]): Promise<void> => {
      const rows = tokens.filter((tok) => tok.hasPlaintext && !tok.revokedAt);
      const resolved = await Promise.all(
        rows.map(async (tok) => {
          try {
            const res = await client.revealGatewayToken(tok.id);
            return [tok.id, res.token] as const;
          } catch {
            return null;
          }
        }),
      );
      const next: Record<string, string> = {};
      for (const row of resolved) if (row) next[row[0]] = row[1];
      setPlaintext(next);
    },
    [client],
  );

  const load = useCallback(async (): Promise<void> => {
    try {
      const next = await client.getGateway();
      setInfo(next);
      setDraft(next);
      setError(undefined);
      void loadPlaintext(next.tokens);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [client, loadPlaintext]);

  const loadStats = useCallback(
    async (windowDays: number): Promise<void> => {
      try {
        setStats(await client.getGatewayStats(windowDays));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    },
    [client],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void loadStats(days);
  }, [loadStats, days]);

  const save = useCallback(async (): Promise<void> => {
    if (!draft) return;
    setBusy(true);
    try {
      const next = await client.setGateway(draft);
      setInfo(next);
      setDraft(next);
      setError(undefined);
      void loadPlaintext(next.tokens);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [client, draft, loadPlaintext]);

  const mint = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const res = await client.createGatewayToken(
        mintLabel.trim() || undefined,
        mintDays || undefined,
      );
      setInfo(res.gateway);
      setDraft(res.gateway);
      setPlaintext((cur) => ({ ...cur, [res.id]: res.token }));
      setError(undefined);
      setMintOpen(false);
      setMintLabel("");
      setMintDays(0);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [client, mintLabel, mintDays]);

  const revoke = useCallback(
    async (id: string): Promise<void> => {
      setBusy(true);
      try {
        const next = await client.revokeGatewayToken(id);
        setInfo(next);
        setDraft(next);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [client],
  );

  const protocol = PROTOCOLS.find((p) => p.id === protocolId) ?? PROTOCOLS[0]!;
  /** Base URL the client points at, plus the path pinned to the chosen dialect. */
  const gatewayUrl = useMemo(() => `${resolveServeUrl()}${protocol.path}`, [protocol.path]);
  /** The dialect-agnostic path: one URL for every body shape. */
  const anyDialectUrl = useMemo(
    () => `${resolveServeUrl()}${draft?.endpoint ?? "/v1/gateway"}`,
    [draft?.endpoint],
  );
  const modelsUrl = useMemo(() => `${resolveServeUrl()}/v1/models`, []);
  /** Models grouped by provider — one `<optgroup>` per provider in the picker. */
  const modelGroups = useMemo(() => {
    const map = new Map<string, { label: string; rows: GatewayModelInfo[] }>();
    for (const m of draft?.models ?? []) {
      let group = map.get(m.providerId);
      if (!group) {
        group = { label: m.providerLabel, rows: [] };
        map.set(m.providerId, group);
      }
      group.rows.push(m);
    }
    return [...map.entries()].map(([id, g]) => ({ id, ...g }));
  }, [draft?.models]);

  /** The picker's model, falling back to the first one so curl always has a target. */
  const selectedModel = useMemo(() => {
    const all = draft?.models ?? [];
    return all.find((m) => m.id === selectedId) ?? all[0];
  }, [draft?.models, selectedId]);

  const curlExample = useMemo(() => {
    const model = selectedModel?.id ?? "provider/model";
    const key = Object.values(plaintext)[0] ?? "YOUR_TOKEN";
    const headers = protocol.headers(key)
      .map((h) => `  -H '${h}' \\\n`)
      .join("");
    return `curl ${gatewayUrl} \\\n${headers}  -d '${protocol.body(model)}'`;
  }, [selectedModel, gatewayUrl, plaintext, protocol]);

  /** Requests rejected before a model was resolved carry no provider/model.
   * They still count in the totals and the daily chart, but a nameless row in a
   * breakdown table says nothing — drop them from both tables. */
  const attributed = useMemo(
    () => (stats?.buckets ?? []).filter((b) => b.provider && b.model && b.provider !== "unknown" && b.model !== "unknown"),
    [stats],
  );
  const byProvider = useMemo(() => groupBy(attributed, (b) => b.provider), [attributed]);
  const byModel = useMemo(() => groupBy(attributed, (b) => b.model), [attributed]);
  const byDay = useMemo(() => {
    const map = new Map<string, Agg>();
    for (const b of stats?.buckets ?? []) {
      let agg = map.get(b.day);
      if (!agg) {
        agg = emptyAgg();
        map.set(b.day, agg);
      }
      addBucket(agg, b);
    }
    return (stats?.dayList ?? []).map((day) => ({ day, agg: map.get(day) ?? emptyAgg() }));
  }, [stats]);
  const peak = Math.max(1, ...byDay.map((d) => d.agg.totalTokens));
  const totals = stats?.totals;

  const patchDraft = (patch: Partial<GatewayInfo>): void => {
    setDraft((cur) => (cur ? { ...cur, ...patch } : cur));
  };

  if (!draft) {
    return (
      <div className="space-y-3">
        {error ? (
          <div className="rounded-lg border border-[var(--color-remove)]/30 bg-[var(--color-remove)]/10 px-3 py-2 text-[12px] text-[var(--color-remove)]">
            {error}
          </div>
        ) : (
          <div className="text-[12px] text-[var(--color-ink-dim)]">{t("Loading…")}</div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded-lg border border-[var(--color-remove)]/30 bg-[var(--color-remove)]/10 px-3 py-2 text-[12px] text-[var(--color-remove)]">
          {error}
        </div>
      )}

      {/* --- Endpoint --------------------------------------------------- */}
      <section className="cp-card p-3">
        <div className="flex items-center justify-between gap-3">
          <div className="cp-eyebrow">{t("Endpoint")}</div>
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1.5 text-[12px] text-[var(--color-ink-dim)]">
              <input
                type="checkbox"
                className="accent-[var(--color-accent)]"
                checked={draft.enabled}
                onChange={(e) => patchDraft({ enabled: e.target.checked })}
              />
              {t("Enable gateway")}
            </label>
            <button type="button" className="cp-btn-primary" disabled={busy} onClick={() => void save()}>
              {t("Save")}
            </button>
            <button type="button" className="cp-btn-ghost" disabled={busy} onClick={() => void load()}>
              {t("Reset")}
            </button>
          </div>
        </div>

        <div className="mt-2 flex items-center gap-2">
          <span className="w-20 shrink-0 text-[11px] text-[var(--color-ink-faint)]">{t("Protocol")}</span>
          <select
            className="cp-input min-w-0 flex-1 py-1.5 text-[12px]"
            aria-label={t("Protocol")}
            value={protocol.id}
            onChange={(e) => setProtocolId(e.target.value as ProtocolPreset["id"])}
          >
            {PROTOCOLS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </div>

        <div className="mt-2 space-y-1.5">
          {[
            { key: "endpoint", label: t("Endpoint"), value: gatewayUrl },
            { key: "any", label: t("Any dialect"), value: anyDialectUrl },
            { key: "models", label: t("Model list"), value: modelsUrl },
          ].map((row) => (
            <div key={row.key} className="flex items-center gap-2">
              <span className="w-20 shrink-0 text-[11px] text-[var(--color-ink-faint)]">{row.label}</span>
              <code className="min-w-0 flex-1 select-all truncate rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-2 py-1.5 font-mono text-[11px] text-[var(--color-ink)]">
                {row.value}
              </code>
              <button
                type="button"
                className="cp-btn-ghost shrink-0"
                onClick={() => void copy(row.key, row.value)}
              >
                {copiedKey === row.key ? t("Copied") : t("Copy")}
              </button>
            </div>
          ))}
        </div>

        <div className="mt-2 flex items-start gap-2">
          <pre className="min-w-0 flex-1 select-all overflow-x-auto rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-2 py-1.5 font-mono text-[10.5px] leading-relaxed text-[var(--color-ink-dim)]">
            {curlExample}
          </pre>
          <button
            type="button"
            className="cp-btn-ghost shrink-0"
            onClick={() => void copy("curl", curlExample)}
          >
            {copiedKey === "curl" ? t("Copied") : t("Copy")}
          </button>
        </div>

      </section>

      {/* --- Tokens ----------------------------------------------------- */}
      <section className="cp-card p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <div className="cp-eyebrow">{t("Access tokens")}</div>
            <span className="cp-chip">{(info?.tokens ?? []).length}</span>
          </div>
          <button
            type="button"
            className="cp-btn-ghost"
            disabled={busy}
            onClick={() => setMintOpen(true)}
          >
            {t("New token")}
          </button>
        </div>
        <div className="mt-1 text-[11px] text-[var(--color-ink-faint)]">
          {t("Tokens are stored encrypted and can be copied at any time.")}
        </div>

        <div className="mt-2 space-y-1.5">
          {(info?.tokens ?? []).length === 0 && (
            <div className="text-[12px] text-[var(--color-ink-dim)]">
              {t("No tokens. A loopback-only gateway may run without one.")}
            </div>
          )}
          {(info?.tokens ?? []).map((tok) => {
            const value = plaintext[tok.id];
            return (
              <div
                key={tok.id}
                className="rounded-lg border border-[var(--color-edge-subtle)] px-2.5 py-1.5"
              >
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--color-ink)]">
                    {tok.label ?? tok.id}
                  </span>
                  <span className="shrink-0 text-[10.5px] text-[var(--color-ink-faint)]">
                    {t("Created")} {tok.createdAt.slice(0, 10)}
                  </span>
                  <span
                    className={`shrink-0 text-[10.5px] ${
                      expired(tok.expiresAt) ? "text-[var(--color-remove)]" : "text-[var(--color-ink-faint)]"
                    }`}
                  >
                    {tok.expiresAt
                      ? `${t("Expires")} ${tok.expiresAt.slice(0, 10)}`
                      : t("Never expires")}
                  </span>
                  <button
                    type="button"
                    className="cp-btn-ghost shrink-0"
                    disabled={busy}
                    onClick={() => void revoke(tok.id)}
                  >
                    {t("Delete")}
                  </button>
                </div>
                <div className="mt-1 flex items-center gap-2">
                  <code className="min-w-0 flex-1 select-all truncate rounded-md border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-2 py-1 font-mono text-[11px] text-[var(--color-ink-dim)]">
                    {value ?? `••••${tok.hint ?? ""}`}
                  </code>
                  {value ? (
                    <button
                      type="button"
                      className="cp-btn-ghost shrink-0"
                      onClick={() => void copy(`token:${tok.id}`, value)}
                    >
                      {copiedKey === `token:${tok.id}` ? t("Copied") : t("Copy")}
                    </button>
                  ) : (
                    <span className="shrink-0 text-[10.5px] text-[var(--color-ink-faint)]">
                      {t("Re-mint to copy")}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Mint dialog: name + lifetime are chosen before the token exists, so a
          token is never minted first and given an expiry afterwards. */}
      {mintOpen && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm"
          onClick={() => setMintOpen(false)}
        >
          <div
            className="w-full max-w-sm animate-fade-in overflow-hidden rounded-2xl border border-[var(--color-edge)] bg-[var(--color-surface)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
            aria-label={t("New token")}
          >
            <div className="flex h-11 items-center gap-2 border-b border-[var(--color-edge-subtle)] px-4">
              <div className="min-w-0 flex-1 text-[13.5px] font-semibold text-[var(--color-ink)]">
                {t("New token")}
              </div>
              <button
                type="button"
                className="cp-icon-btn"
                title={t("Close")}
                onClick={() => setMintOpen(false)}
              >
                <XIcon className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 p-4">
              <label className="block">
                <span className="cp-eyebrow">{t("Name")}</span>
                <input
                  className="cp-input mt-0.5 w-full text-[12.5px]"
                  value={mintLabel}
                  placeholder={t("Optional")}
                  onChange={(e) => setMintLabel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !busy) void mint();
                  }}
                />
              </label>
              <label className="block">
                <span className="cp-eyebrow">{t("Expires")}</span>
                <select
                  className="cp-input mt-0.5 w-full text-[12.5px]"
                  value={mintDays}
                  onChange={(e) => setMintDays(Number(e.target.value))}
                >
                  {TOKEN_LIFETIMES.map((d) => (
                    <option key={d} value={d}>
                      {d === 0 ? t("Never expires") : t("Expires in N days").replace("N", String(d))}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-[var(--color-edge-subtle)] px-4 py-3">
              <button type="button" className="cp-btn-ghost" onClick={() => setMintOpen(false)}>
                {t("Cancel")}
              </button>
              <button type="button" className="cp-btn-primary" disabled={busy} onClick={() => void mint()}>
                {t("Create")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* --- Models ----------------------------------------------------- */}
      <section className="cp-card p-3">
        <div className="flex items-center gap-2">
          <div className="cp-eyebrow">{t("Models")}</div>
          <span className="cp-chip">{(draft.models ?? []).length}</span>
        </div>

        {(draft.models ?? []).length === 0 ? (
          <div className="mt-2 text-[12px] text-[var(--color-ink-dim)]">
            {t("No models configured yet. Add a provider under Models and it appears here.")}
          </div>
        ) : (
          <>
            <div className="mt-2 flex items-center gap-2">
              <select
                className="cp-input min-w-0 flex-1 py-1.5 text-[12px]"
                aria-label={t("Models")}
                value={selectedModel?.id ?? ""}
                onChange={(e) => setSelectedId(e.target.value)}
              >
                {modelGroups.map((group) => (
                  <optgroup key={group.id} label={`${group.label} · ${group.id}`}>
                    {group.rows.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.model}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
              <button
                type="button"
                className="cp-btn-ghost shrink-0"
                disabled={!selectedModel}
                title={t("Copy model id")}
                onClick={() => selectedModel && void copy(`model:${selectedModel.id}`, selectedModel.id)}
              >
                {copiedKey === `model:${selectedModel?.id}` ? t("Copied") : t("Copy")}
              </button>
            </div>
            {selectedModel && (
              <div className="mt-1.5 select-all truncate font-mono text-[10.5px] text-[var(--color-ink-faint)]">
                {selectedModel.id}
              </div>
            )}
          </>
        )}
      </section>

      {/* --- Usage ------------------------------------------------------ */}
      <section className="cp-card p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <div className="cp-eyebrow">{t("Usage")}</div>
            {totals && totals.requests > 0 && (
              <span className="cp-chip">{t("last N days").replace("N", String(days))}</span>
            )}
          </div>
          <div className="flex gap-0.5 rounded-lg border border-[var(--color-edge-subtle)] p-0.5">
            {WINDOWS.map((w) => (
              <button
                key={w}
                type="button"
                className={`shrink-0 rounded-md px-2 py-0.5 text-[11px] tabular-nums transition-colors ${
                  days === w
                    ? "bg-[var(--color-accent-dim)] text-[var(--color-ink)]"
                    : "text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)]"
                }`}
                onClick={() => setDays(w)}
              >
                {w === 1 ? t("1 day") : `${w} ${t("days")}`}
              </button>
            ))}
          </div>
        </div>

        {!stats || (totals?.requests ?? 0) === 0 ? (
          <div className="mt-2 text-[12px] text-[var(--color-ink-dim)]">
            {t("No gateway traffic in this window.")}
          </div>
        ) : (
          <>
            {/* KPI tiles */}
            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[
                { label: t("Requests"), value: num(totals!.requests), sub: `${num(totals!.failed)} ${t("failed")}` },
                { label: t("Success rate"), value: pct(totals!.successRate), sub: `${num(totals!.ok)} ${t("ok")}` },
                { label: t("Total tokens"), value: compact(totals!.totalTokens), sub: `${t("Input tokens")} ${compact(totals!.inputTokens)}` },
                { label: t("Cache hit"), value: pct(totals!.cacheHitRate), sub: `${t("Cache read")} ${compact(totals!.cacheReadTokens)}` },
              ].map((tile) => (
                <div
                  key={tile.label}
                  className="rounded-lg border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-2.5 py-2"
                >
                  <div className="text-[10px] uppercase tracking-wide text-[var(--color-ink-faint)]">
                    {tile.label}
                  </div>
                  <div className="mt-0.5 font-mono text-[15px] tabular-nums leading-tight text-[var(--color-ink)]">
                    {tile.value}
                  </div>
                  <div className="truncate text-[10px] tabular-nums text-[var(--color-ink-faint)]">{tile.sub}</div>
                </div>
              ))}
            </div>

            {/* Daily chart: stacked input/output columns */}
            <div className="mt-3 flex items-center justify-between">
              <div className="cp-eyebrow">{t("Tokens by day")}</div>
              <div className="flex items-center gap-3 text-[10px] text-[var(--color-ink-faint)]">
                <span className="flex items-center gap-1">
                  <span className="h-2 w-2 rounded-sm bg-[var(--color-accent)]" />
                  {t("Input tokens")}
                </span>
                <span className="flex items-center gap-1">
                  <span className="h-2 w-2 rounded-sm bg-[var(--color-info)]" />
                  {t("Output tokens")}
                </span>
              </div>
            </div>
            <div className="mt-1.5 flex h-24 items-end gap-1">
              {byDay.map((d, i) => {
                const total = d.agg.totalTokens;
                const h = (total / peak) * 100;
                const inShare = total > 0 ? d.agg.inputTokens / total : 0;
                const showLabel = byDay.length <= 7 || i % Math.ceil(byDay.length / 7) === 0;
                return (
                  <div key={d.day} className="flex min-w-0 flex-1 flex-col items-center gap-1">
                    <div
                      className="flex w-full flex-1 flex-col justify-end"
                      title={`${d.day} · ${num(total)} tokens · ${num(d.agg.requests)} ${t("Requests")}`}
                    >
                      <div
                        className="flex w-full flex-col justify-end overflow-hidden rounded-sm"
                        style={{ height: `${Math.max(total > 0 ? 3 : 0, h)}%` }}
                      >
                        <div
                          className="w-full bg-[var(--color-info)]"
                          style={{ height: `${(1 - inShare) * 100}%` }}
                        />
                        <div className="w-full bg-[var(--color-accent)]" style={{ height: `${inShare * 100}%` }} />
                      </div>
                    </div>
                    <span className="w-full truncate text-center font-mono text-[9px] tabular-nums text-[var(--color-ink-faint)]">
                      {showLabel ? d.day.slice(5) : ""}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className="mt-3 grid gap-3 lg:grid-cols-2">
              <StatsTable title={t("By provider")} rows={byProvider} />
              <StatsTable title={t("By model")} rows={byModel} />
            </div>

            <div className="cp-eyebrow mt-3">{t("By endpoint")}</div>
            <div className="mt-1 overflow-hidden rounded-lg border border-[var(--color-edge-subtle)]">
              <div className="grid grid-cols-[minmax(0,1fr)_56px_56px_72px] gap-2 bg-[var(--color-surface-sunken)] px-2.5 py-1 text-[10px] uppercase tracking-wide text-[var(--color-ink-faint)]">
                <span className="truncate">{t("Endpoint")}</span>
                <span className="text-right">{t("Requests")}</span>
                <span className="text-right">{t("Success")}</span>
                <span className="text-right">{t("Total tokens")}</span>
              </div>
              {(stats.endpoints ?? []).map((ep) => (
                <div
                  key={ep.endpoint}
                  className="grid grid-cols-[minmax(0,1fr)_56px_56px_72px] gap-2 border-t border-[var(--color-edge-subtle)] px-2.5 py-1 text-[11px] transition-colors hover:bg-[var(--color-surface-hover)]"
                >
                  <span className="truncate font-mono text-[var(--color-ink)]">{ep.endpoint}</span>
                  <span className="text-right font-mono tabular-nums text-[var(--color-ink-dim)]">
                    {num(ep.requests)}
                  </span>
                  <span className="text-right font-mono tabular-nums text-[var(--color-ink-dim)]">
                    {pct(ep.successRate)}
                  </span>
                  <span className="text-right font-mono tabular-nums text-[var(--color-ink-dim)]">
                    {compact(ep.totalTokens)}
                  </span>
                </div>
              ))}
            </div>
          </>
        )}
      </section>
    </div>
  );
}

function StatsTable({ title, rows }: { title: string; rows: { name: string; agg: Agg }[] }): React.ReactElement {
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

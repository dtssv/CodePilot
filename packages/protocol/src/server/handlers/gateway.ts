// Gateway control-plane RPCs.
//
// Wire traffic never passes through here — that lives in `../gateway/server.ts`
// behind `POST /v1/gateway`. These handlers only edit the `gateway` block of the
// user config and read the usage log, so the settings UI can configure the
// gateway and chart its traffic over RPC like any other panel.

import { createHash, randomBytes } from "node:crypto";
import {
  GatewayConfigSchema,
  listSelectableModels,
  loadConfigWithSources,
  readUserConfigFile,
  writeUserConfigFile,
  type GatewayConfig,
  type GatewayToken,
} from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import { assertInitialized, type ServerContext } from "../context.js";
import { clampDays, loadStats, type GatewayStatsSummary } from "../../gateway/stats.js";

/** Token as the UI sees it: identity + hint, never the hash or the plaintext. */
interface GatewayTokenView {
  id: string;
  label?: string | undefined;
  /** Last 4 characters of the plaintext, so several tokens stay tellable apart. */
  hint?: string | undefined;
  /**
   * Whether the plaintext is still recoverable. Tokens minted before the
   * plaintext was retained cannot be revealed and must be re-minted.
   */
  hasPlaintext: boolean;
  createdAt: string;
  /** ISO instant after which the token is refused; absent means never. */
  expiresAt?: string | undefined;
  revokedAt?: string | undefined;
}

/** A model the gateway will serve, straight from the configured providers. */
interface GatewayModelView {
  /** `providerId/model` — what a client puts in the request body. */
  id: string;
  providerId: string;
  providerLabel: string;
  model: string;
}

export interface GatewayGetResult {
  enabled: boolean;
  /** Path that serves every dialect. */
  endpoint: string;
  maxBodyBytes?: number | undefined;
  rateLimit?: { rpm?: number | undefined; tpm?: number | undefined } | undefined;
  /** Every model reachable through this endpoint — no separate route table. */
  models: GatewayModelView[];
  tokens: GatewayTokenView[];
}

const DEFAULT_ENDPOINT = "/v1/gateway";

function redactToken(t: GatewayToken): GatewayTokenView {
  return {
    id: t.id,
    label: t.label,
    hint: t.hint,
    hasPlaintext: typeof t.token === "string" && t.token.length > 0,
    createdAt: t.createdAt,
    expiresAt: t.expiresAt,
    revokedAt: t.revokedAt,
  };
}

function view(gw: GatewayConfig | undefined): GatewayGetResult {
  const cfg = gw ?? {};
  return {
    // Absent means on — the gateway exists to expose the configured models.
    enabled: cfg.enabled !== false,
    endpoint: cfg.endpoint ?? DEFAULT_ENDPOINT,
    maxBodyBytes: cfg.maxBodyBytes,
    rateLimit: cfg.rateLimit,
    models: [],
    // Revoked tokens are already refused by `authorize` and no longer minted by
    // `handleGatewayTokenRevoke`; hiding them here keeps legacy rows out of the
    // panel and drops them from the config on the next settings save.
    tokens: (cfg.tokens ?? []).filter((t) => !t.revokedAt).map(redactToken),
  };
}

function modelsOf(config: Parameters<typeof listSelectableModels>[0]): GatewayModelView[] {
  return listSelectableModels(config).map((m) => ({
    id: m.id,
    providerId: m.providerId,
    providerLabel: m.providerLabel,
    model: m.model,
  }));
}

export async function handleGatewayGet(ctx: ServerContext, _params: Record<string, never> = {}): Promise<GatewayGetResult> {
  assertInitialized(ctx);
  try {
    const loaded = await loadConfigWithSources(ctx.defaultCwd);
    return { ...view(loaded.config.gateway), models: modelsOf(loaded.config) };
  } catch {
    return view(undefined);
  }
}

/** Replace the whole `gateway` block. Validation happens against the same
 * schema the config loader uses, so an invalid write can never land on disk. */
export async function handleGatewaySet(ctx: ServerContext, params: { gateway?: unknown | undefined }): Promise<GatewayGetResult> {
  assertInitialized(ctx);
  const { raw } = await readUserConfigFile();
  const existing = (raw.gateway as GatewayConfig | undefined) ?? {};
  const incoming = params?.gateway as (Record<string, unknown> & { tokens?: unknown | undefined }) | undefined;
  // `models` is a read-only projection of `providers`, not part of the stored
  // block — a round-trip save echoes it back, so drop it before strict parsing.
  if (incoming) delete incoming.models;
  // The UI only ever sees redacted tokens (id + hint), so a round-trip save must
  // not be expected to carry the hash. Restore it from what is on disk before
  // validating; an unknown token id is genuinely new and still gets rejected.
  if (incoming && Array.isArray(incoming.tokens)) {
    const stored = new Map((existing.tokens ?? []).map((t) => [t.id, t]));
    incoming.tokens = incoming.tokens.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const t = entry as Record<string, unknown>;
      // `hasPlaintext` is a projection of the stored token, not a config field —
      // the schema is strict, so drop it before parsing.
      delete t.hasPlaintext;
      const prev = typeof t.id === "string" ? stored.get(t.id) : undefined;
      if (!prev?.hash) return t;
      // Keep the stored plaintext when the round-trip did not carry one, or the
      // token would become un-revealable after any unrelated settings save.
      return {
        ...t,
        hash: prev.hash,
        ...(t.token === undefined && prev.token ? { token: prev.token } : {}),
      };
    });
  }
  const parsed = GatewayConfigSchema.safeParse(incoming ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new RpcError(ErrorCode.InvalidParams, first ? `${first.path.join(".") || "gateway"}: ${first.message}` : "invalid gateway config");
  }
  const next = { ...raw };
  if (params.gateway === undefined) delete next.gateway;
  else next.gateway = parsed.data;
  await writeUserConfigFile(next);
  // Re-read so the response reflects the merged config (models included).
  try {
    const loaded = await loadConfigWithSources(ctx.defaultCwd);
    return { ...view(loaded.config.gateway), models: modelsOf(loaded.config) };
  } catch {
    return view(parsed.data);
  }
}

/**
 * Mint an access token. The plaintext is returned and also retained (encrypted
 * at rest by `secretCrypto`) so the settings panel can show it again later;
 * authentication still compares only the hash.
 */
export async function handleGatewayTokenCreate(
  ctx: ServerContext,
  params: {
    label?: string | undefined;
    expiresInDays?: number | undefined;
  } = {},
): Promise<{
  token: string;
  id: string;
  hint: string;
  gateway: GatewayGetResult;
}> {
  assertInitialized(ctx);
  const plaintext = randomBytes(24).toString("base64url");
  const { raw } = await readUserConfigFile();
  const existing = (raw.gateway as GatewayConfig | undefined) ?? {};
  const tokens = [...(existing.tokens ?? [])];
  const id = `tok_${randomBytes(6).toString("hex")}`;
  const hint = plaintext.slice(-4);
  // Absent / 0 / negative means "never expires" — the default, so the plain
  // "New token" button keeps minting non-expiring tokens.
  const days = Number(params?.expiresInDays);
  const expiresAt = Number.isFinite(days) && days > 0 ? new Date(Date.now() + Math.min(days, 3650) * 86_400_000).toISOString() : undefined;
  const created: GatewayToken = {
    id,
    label: params?.label?.trim() || undefined,
    hash: `sha256:${createHash("sha256").update(plaintext).digest("hex")}`,
    token: plaintext,
    hint,
    createdAt: new Date().toISOString(),
    expiresAt,
  };
  tokens.push(created);
  const gateway: GatewayConfig = { ...existing, tokens };
  await writeUserConfigFile({ ...raw, gateway });
  return { token: plaintext, id, hint, gateway: view(gateway) };
}

/**
 * Reveal one token's plaintext, so it can be copied any time instead of only in
 * the mint toast. Deliberately its own RPC: `gateway/get` stays hint-only, and
 * this method is absent from `REMOTE_METHOD_CAPS`, so a paired phone cannot pull
 * the master token off the host.
 */
export async function handleGatewayTokenReveal(ctx: ServerContext, params: { id: string }): Promise<{ id: string; token: string; hint?: string | undefined }> {
  assertInitialized(ctx);
  if (!params?.id) throw new RpcError(ErrorCode.InvalidParams, "id required");
  const { raw } = await readUserConfigFile();
  const existing = (raw.gateway as GatewayConfig | undefined) ?? {};
  const found = (existing.tokens ?? []).find((t) => t.id === params.id);
  if (!found) throw new RpcError(ErrorCode.InvalidParams, `unknown token ${params.id}`);
  if (!found.token) {
    throw new RpcError(ErrorCode.InvalidParams, `token ${params.id} was minted before plaintext retention; create a new one to copy it`);
  }
  return { id: found.id, token: found.token, hint: found.hint };
}

/** Revoke a token by deleting it. A revoked token has no further use, and
 * keeping the row only grew the config with dead entries the panel had to grey
 * out — so the entry is removed outright. */
export async function handleGatewayTokenRevoke(ctx: ServerContext, params: { id: string }): Promise<GatewayGetResult> {
  assertInitialized(ctx);
  if (!params?.id) throw new RpcError(ErrorCode.InvalidParams, "id required");
  const { raw } = await readUserConfigFile();
  const existing = (raw.gateway as GatewayConfig | undefined) ?? {};
  const tokens = existing.tokens ?? [];
  if (!tokens.some((t) => t.id === params.id)) {
    throw new RpcError(ErrorCode.InvalidParams, `unknown token ${params.id}`);
  }
  const gateway: GatewayConfig = {
    ...existing,
    tokens: tokens.filter((t) => t.id !== params.id),
  };
  await writeUserConfigFile({ ...raw, gateway });
  return view(gateway);
}

/**
 * Usage statistics. `buckets` is already keyed by day × provider × model, which
 * is the breakdown the settings panel renders; `endpoints` answers "which path
 * is being called". The window is clamped to {@link STATS_MAX_DAYS}.
 */
export async function handleGatewayStats(
  ctx: ServerContext,
  params: {
    days?: number | undefined;
    now?: number | undefined;
    tzOffsetMinutes?: number | undefined;
  } = {},
): Promise<GatewayStatsSummary & { days: number }> {
  assertInitialized(ctx);
  const days = clampDays(params?.days);
  const summary = await loadStats({
    days,
    now: params?.now,
    tzOffsetMinutes: params?.tzOffsetMinutes,
  });
  return { ...summary, days };
}

// The gateway's single HTTP entry point.
//
// ONE path serves every dialect: the URL never selects the protocol, the
// request body does. The native
// paths (`/v1/messages`, `/v1/responses`, `/v1/chat/completions`) are accepted
// as aliases so an existing SDK can be pointed here by changing only its base
// URL; an alias pins the dialect, which is what those clients assume anyway.
//
// Every request appends one line to the usage log (`./stats.ts`) — success or
// failure, streamed or not. Accounting must never fail a request, so all write
// paths there are already fail-soft.

import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  applyProviderAndModel,
  buildSingleProvider,
  listSelectableModels,
  type CodepilotConfig,
  type GatewayConfig,
  type ChatProvider,
  type GatewayProtocol,
  type GatewayToken,
  type UsageInfo,
} from "@codepilot/core";
import { detectDialect } from "./dialect.js";
import { appendUsage } from "./stats.js";
import { GatewayBadRequest, buildResponseBody, createSerializer, parseRequest, renderFrame, type SseFrame } from "./translate.js";

/** Native paths accepted as aliases; the value pins the dialect. */
const ALIAS_DIALECTS: Record<string, GatewayProtocol> = {
  "/v1/messages": "anthropic",
  "/v1/responses": "openai-responses",
  "/v1/chat/completions": "openai-chat",
};

const DEFAULT_ENDPOINT = "/v1/gateway";
const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;
/** Model discovery, the one GET the gateway answers. Not dialect-specific. */
const MODELS_PATH = "/v1/models";

interface GatewayServerOptions {
  /**
   * Read the live config per request, so editing providers in the UI takes
   * effect without restarting the daemon.
   */
  getConfig: () => CodepilotConfig | undefined | Promise<CodepilotConfig | undefined>;
  /** Where the usage log lives; defaults to `~/.codepilot/gateway`. */
  statsDir?: string | undefined;
  now?: (() => number) | undefined;
  /** Resolve the upstream provider for one route. Defaults to building it from
   * the merged config; tests inject a fake so no network is involved. */
  buildProvider?: ((config: CodepilotConfig, providerId: string, model: string) => Pick<ChatProvider, "name" | "stream">) | undefined;
}

/** Returned by the handler so the caller knows whether to keep serving. */
type GatewayHandler = (req: IncomingMessage, res: ServerResponse) => Promise<boolean>;

function tokenHash(plain: string): string {
  return `sha256:${createHash("sha256").update(plain).digest("hex")}`;
}

function hashMatches(stored: string, presented: string): boolean {
  const a = Buffer.from(stored, "utf-8");
  const b = Buffer.from(tokenHash(presented), "utf-8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A token is live when it was not revoked and its expiry has not passed.
 * No `expiresAt` means it never expires — the default, so existing configs
 * keep working unchanged. */
function isTokenLive(t: GatewayToken, now: number): boolean {
  if (t.revokedAt) return false;
  if (!t.expiresAt) return true;
  const at = Date.parse(t.expiresAt);
  return Number.isFinite(at) && at > now;
}

/** Constant-time lookup among live tokens; `undefined` when none match. */
function findToken(gw: GatewayConfig, presented: string, now: number): GatewayToken | undefined {
  for (const t of gw.tokens ?? []) {
    if (!isTokenLive(t, now)) continue;
    if (hashMatches(t.hash, presented)) return t;
  }
  return undefined;
}

/** Bearer header, plus `x-api-key` because that is what Anthropic SDKs send. */
function presentedToken(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    const v = auth.slice(7).trim();
    if (v) return v;
  }
  const key = req.headers["x-api-key"];
  if (typeof key === "string" && key.trim()) return key.trim();
  return undefined;
}

/** Whether a socket address is this machine. A dual-stack listener reports an
 * IPv4 loopback client as `::ffff:127.0.0.1`. */
function isLoopbackAddr(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  return a === "::1" || a === "127.0.0.1" || a.startsWith("127.");
}

type ErrorKind = "invalid_request_error" | "authentication_error" | "not_found_error" | "rate_limit_error" | "api_error";

const STATUS_KIND: Record<number, ErrorKind> = {
  400: "invalid_request_error",
  401: "authentication_error",
  404: "not_found_error",
  413: "invalid_request_error",
  429: "rate_limit_error",
  502: "api_error",
  503: "api_error",
};

/** Error body in the caller's dialect, so SDKs raise their native exception. */
function errorBody(dialect: GatewayProtocol | undefined, status: number, message: string): unknown {
  const kind = STATUS_KIND[status] ?? "api_error";
  if (dialect === "anthropic") {
    return { type: "error", error: { type: kind, message } };
  }
  if (dialect === "openai-responses") {
    return { error: { message, type: kind, code: kind }, object: "error" };
  }
  return { error: { message, type: kind, code: kind } };
}

type AuthVerdict = { ok: true } | { ok: false; status: number; message: string };

/**
 * Shared auth for both entry points (the POST endpoint and the model list).
 * Configured tokens gate every caller; with no tokens configured only loopback
 * may in, because serving a LAN caller would hand out the user's provider
 * credentials.
 */
function authorize(gw: GatewayConfig, req: IncomingMessage): AuthVerdict {
  const now = Date.now();
  const liveTokens = (gw.tokens ?? []).filter((t) => isTokenLive(t, now));
  if (liveTokens.length > 0) {
    const presented = presentedToken(req);
    if (!presented) return { ok: false, status: 401, message: "missing bearer token" };
    if (!findToken(gw, presented, now)) {
      // A configured-but-expired token is indistinguishable from a wrong one to
      // the caller; say "expired" only when it would otherwise have matched, so
      // a client can tell "rotate me" apart from "wrong secret".
      const expired = (gw.tokens ?? []).some((t) => t.expiresAt && !isTokenLive(t, now) && hashMatches(t.hash, presented));
      return {
        ok: false,
        status: 401,
        message: expired ? "token expired" : "invalid token",
      };
    }
    return { ok: true };
  }
  if (!isLoopbackAddr(req.socket.remoteAddress)) {
    return {
      ok: false,
      status: 401,
      message: "a token is required when the gateway is reached from another machine",
    };
  }
  return { ok: true };
}

/**
 * `GET /v1/models` body. Carries the OpenAI list shape and the Anthropic
 * `type: "model"` / `created_at` fields on the same entries, so either vendor's
 * SDK parses it without a branch — which is the point of one endpoint serving
 * all three dialects.
 */
function modelListBody(models: ReturnType<typeof listSelectableModels>, createdSeconds: number): unknown {
  return {
    object: "list",
    data: models.map((m) => ({
      id: m.id,
      object: "model",
      type: "model",
      created: createdSeconds,
      created_at: new Date(createdSeconds * 1000).toISOString(),
      owned_by: m.providerId,
      display_name: m.model,
    })),
    has_more: false,
  };
}

interface ResolvedTarget {
  providerId: string;
  /** Upstream model id after alias resolution. */
  model: string;
  /** What the client asked for — echoed back so SDKs see their own name. */
  clientModel: string;
}

/**
 * Map the model the client asked for onto the models already configured under
 * `providers`. The gateway owns no model list of its own: whatever the user can
 * select in the UI is exactly what this endpoint serves, so adding a provider
 * is the whole configuration step.
 *
 * Accepts `providerId/model`, a bare model name when unambiguous, or a
 * `models.aliases` key.
 */
function resolveTarget(cfg: CodepilotConfig, wanted: string): ResolvedTarget | { ambiguous: true } | undefined {
  const selectable = listSelectableModels(cfg);
  const exact = selectable.filter((m) => m.id === wanted);
  const byModel = exact.length > 0 ? exact : selectable.filter((m) => m.model === wanted);
  if (byModel.length === 0) return undefined;
  // The same bare model name under two providers cannot be guessed; make the
  // client disambiguate rather than silently billing one of them.
  const ids = new Set(byModel.map((m) => `${m.providerId}/${m.model}`));
  if (ids.size > 1) return { ambiguous: true };
  return {
    providerId: byModel[0]!.providerId,
    model: byModel[0]!.model,
    clientModel: wanted,
  };
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new GatewayBadRequest(`request body exceeds ${limit} bytes`, 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

function getPath(req: IncomingMessage): string {
  return new URL(req.url ?? "/", "http://localhost").pathname;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

/** Coarse class for the usage log — never the upstream message, which can
 * echo prompts back. */
function errorClass(status: number): string {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 400 || status === 413) return "bad_request";
  if (status >= 500) return "upstream";
  return "error";
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

interface RateState {
  windowStart: number;
  requests: number;
  tokens: number;
}

/** Fixed-window counters, shared by every model. In-memory on purpose: the
 * gateway is a local single-process sidecar, and a restarted daemon resetting
 * its window is strictly safer than persisting it. */
const rateStates = new Map<string, RateState>();

function admit(gw: GatewayConfig, now: number, estimate: number): boolean {
  const limit = gw.rateLimit;
  if (!limit) return true;
  const key = "global";
  let st = rateStates.get(key);
  if (!st || now - st.windowStart >= 60_000) {
    st = { windowStart: now, requests: 0, tokens: 0 };
    rateStates.set(key, st);
  }
  if (limit.rpm !== undefined && st.requests + 1 > limit.rpm) return false;
  if (limit.tpm !== undefined && st.tokens + estimate > limit.tpm) return false;
  st.requests += 1;
  st.tokens += estimate;
  return true;
}

function writeFrames(res: ServerResponse, frames: SseFrame[]): void {
  if (res.writableEnded) return;
  for (const f of frames) res.write(renderFrame(f));
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Build the request handler the HTTP server calls for every inbound request.
 * Returns `false` when the path is not a gateway path, so the caller can fall
 * through to static serving / the WebSocket 426 notice.
 */
export function createGatewayHandler(opts: GatewayServerOptions): GatewayHandler {
  const now = opts.now ?? (() => Date.now());
  return (req, res) => handleGatewayRequest(req, res, opts, now);
}

interface GatewayUsageBase {
  t: number;
  ep: string;
  d: GatewayProtocol;
  p: string;
  m: string;
  ms: number;
}

async function handleGatewayRequest(req: IncomingMessage, res: ServerResponse, opts: GatewayServerOptions, now: () => number): Promise<boolean> {
  const path = getPath(req);
  const aliasDialect = ALIAS_DIALECTS[path];
  let cfg: CodepilotConfig | undefined;
  try {
    cfg = await opts.getConfig();
  } catch {
    cfg = undefined;
  }
  const gw: GatewayConfig = cfg?.gateway ?? {};
  const endpoint = gw.endpoint ?? DEFAULT_ENDPOINT;
  const isModels = path === MODELS_PATH;
  if (path !== endpoint && !aliasDialect && !isModels) return false;

  // --- Model list -------------------------------------------------------
  if (isModels) return handleModelListRequest(req, res, gw, cfg, now);

  // On by default: the endpoint exists to expose the configured models, so an
  // absent flag means "serve". Only an explicit `false` opts out.
  if (gw.enabled === false) return false;
  if (req.method !== "POST") {
    sendJson(res, 405, errorBody(aliasDialect, 405, "gateway accepts POST only"));
    return true;
  }

  const startedAt = now();
  // Account for rejections too. A request refused before a provider is ever
  // touched is still a failed call, and leaving it out would peg the
  // success-rate column at 100% and hide exactly the failures worth seeing.
  let statsDialect: GatewayProtocol | undefined = aliasDialect;
  const fail = async (status: number, message: string, ids?: { p?: string | undefined; m?: string | undefined }): Promise<boolean> => {
    sendJson(res, status, errorBody(statsDialect, status, message));
    await appendUsage(
      {
        t: now(),
        ep: path,
        d: statsDialect ?? "unknown",
        p: ids?.p ?? "",
        m: ids?.m ?? "",
        ok: false,
        err: errorClass(status),
        ms: now() - startedAt,
      },
      { dir: opts.statsDir },
    );
    return true;
  };
  const limit = gw.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  let raw: string;
  try {
    raw = await readBody(req, limit);
  } catch (err) {
    const tooBig = err instanceof GatewayBadRequest;
    return fail(tooBig ? 413 : 400, messageOf(err));
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return fail(400, "request body is not valid JSON");
  }

  const dialect = aliasDialect ?? detectDialect({ body, headers: req.headers });
  if (!dialect) {
    return fail(400, "could not determine the request dialect; set X-Codepilot-Dialect");
  }
  statsDialect = dialect;

  // --- Auth -------------------------------------------------------------
  const auth = authorize(gw, req);
  if (!auth.ok) return fail(auth.status, auth.message);

  // --- Parse ------------------------------------------------------------
  let parsed: ReturnType<typeof parseRequest>;
  try {
    parsed = parseRequest(dialect, body);
  } catch (err) {
    return fail(400, messageOf(err));
  }

  // --- Model ------------------------------------------------------------
  // No route table: the gateway serves exactly the models already configured
  // under `providers`. Adding a provider in Settings is the whole setup.
  const resolved = resolveTarget(cfg!, parsed.model);
  if (resolved === undefined) {
    return fail(404, `model ${parsed.model} is not configured`);
  }
  if ("ambiguous" in resolved) {
    return fail(400, `model ${parsed.model} is configured under several providers`);
  }
  const ids = { p: resolved.providerId, m: resolved.model };
  if (!admit(gw, startedAt, Math.ceil(raw.length / 4))) {
    return fail(429, "rate limit exceeded", ids);
  }

  // --- Provider ---------------------------------------------------------
  let provider: Pick<ChatProvider, "name" | "stream">;
  try {
    const applied = applyProviderAndModel(cfg!, resolved.providerId, resolved.model);
    provider = opts.buildProvider ? opts.buildProvider(applied.config, resolved.providerId, resolved.model) : buildSingleProvider(applied.config);
  } catch (err) {
    return fail(502, `provider unavailable: ${messageOf(err)}`, {
      p: resolved.providerId,
      m: resolved.model,
    });
  }

  const abort = new AbortController();
  res.on("close", () => abort.abort());

  const base: GatewayUsageBase = {
    t: now(),
    ep: path,
    d: dialect,
    p: resolved.providerId,
    m: resolved.model,
    ms: 0,
  };

  const stream: AsyncIterable<import("@codepilot/core").StreamEvent> = provider.stream({
    model: resolved.model,
    messages: parsed.messages,
    tools: parsed.tools,
    systemPrompt: parsed.system,
    systemPromptBlocks: parsed.systemBlocks,
    maxTokens: parsed.maxTokens,
    reasoningEffort: parsed.reasoningEffort,
    thinkingBudget: parsed.thinkingBudget,
    toolChoice: parsed.toolChoice === "none" ? "none" : "auto",
    signal: abort.signal,
  });

  if (parsed.stream) {
    return handleStreamingGatewayRequest({
      res,
      stream,
      dialect,
      resolved,
      opts,
      startedAt,
      base,
      now,
    });
  }
  return handleNonStreamingGatewayRequest({
    res,
    stream,
    dialect,
    resolved,
    opts,
    startedAt,
    base,
    now,
  });
}

// Discovery, not inference: it never reaches a provider, so it is neither
// rate-limited nor written to the usage log. Answered as JSON even when the
// gateway is off, so an SDK probing the base URL never gets HTML back.
function handleModelListRequest(req: IncomingMessage, res: ServerResponse, gw: GatewayConfig, cfg: CodepilotConfig | undefined, now: () => number): boolean {
  if (req.method !== "GET") {
    sendJson(res, 405, errorBody(undefined, 405, "model list accepts GET only"));
    return true;
  }
  if (gw.enabled === false) {
    sendJson(res, 404, errorBody(undefined, 404, "gateway is disabled"));
    return true;
  }
  const modelsAuth = authorize(gw, req);
  if (!modelsAuth.ok) {
    sendJson(res, modelsAuth.status, errorBody(undefined, modelsAuth.status, modelsAuth.message));
    return true;
  }
  const models = cfg ? listSelectableModels(cfg) : [];
  sendJson(res, 200, modelListBody(models, Math.floor(now() / 1000)));
  return true;
}

async function handleStreamingGatewayRequest(input: {
  res: ServerResponse;
  stream: AsyncIterable<import("@codepilot/core").StreamEvent>;
  dialect: GatewayProtocol;
  resolved: ResolvedTarget;
  opts: GatewayServerOptions;
  startedAt: number;
  base: GatewayUsageBase;
  now: () => number;
}): Promise<boolean> {
  const { res, stream, dialect, resolved, opts, startedAt, base, now } = input;
  const serializer = createSerializer(dialect);
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  writeFrames(res, serializer.start(resolved.clientModel));

  let usage: UsageInfo | undefined;
  let finishReason = "stop";
  let failure: string | undefined;
  let status = 200;
  try {
    for await (const ev of stream) {
      if (ev.kind === "usage") {
        usage = ev.usage;
        continue;
      }
      if (ev.kind === "done") {
        finishReason = ev.finishReason;
        continue;
      }
      if (ev.kind === "error") {
        failure = ev.message;
        status = 502;
      }
      writeFrames(res, serializer.push(ev));
    }
    writeFrames(res, serializer.finish(finishReason, usage));
  } catch (err) {
    failure = messageOf(err);
    status = 502;
    writeFrames(res, serializer.push({ kind: "error", message: failure }));
  }
  if (!res.writableEnded) res.end();

  await appendUsage(
    {
      ...base,
      i: usage?.input,
      o: usage?.output,
      cr: usage?.cacheRead,
      cw: usage?.cacheWrite,
      ok: failure === undefined,
      err: failure === undefined ? undefined : errorClass(status),
      ms: now() - startedAt,
    },
    { dir: opts.statsDir, now: base.t },
  );
  return true;
}

async function handleNonStreamingGatewayRequest(input: {
  res: ServerResponse;
  stream: AsyncIterable<import("@codepilot/core").StreamEvent>;
  dialect: GatewayProtocol;
  resolved: ResolvedTarget;
  opts: GatewayServerOptions;
  startedAt: number;
  base: GatewayUsageBase;
  now: () => number;
}): Promise<boolean> {
  const { res, stream, dialect, resolved, opts, startedAt, base, now } = input;
  let text = "";
  let thinking = "";
  const toolCalls: { id: string; name: string; input: unknown }[] = [];
  let usage: UsageInfo | undefined;
  let finishReason = "stop";
  let failure: string | undefined;
  try {
    for await (const ev of stream) {
      if (ev.kind === "text_delta") text += ev.text;
      else if (ev.kind === "thinking_delta") thinking += ev.text;
      else if (ev.kind === "tool_call") toolCalls.push({ ...ev.toolCall });
      else if (ev.kind === "usage") usage = ev.usage;
      else if (ev.kind === "done") finishReason = ev.finishReason;
      else if (ev.kind === "error") failure = ev.message;
    }
  } catch (err) {
    failure = messageOf(err);
  }

  if (failure !== undefined) {
    sendJson(res, 502, errorBody(dialect, 502, failure));
  } else {
    sendJson(
      res,
      200,
      buildResponseBody(dialect, {
        model: resolved.clientModel,
        text,
        thinking: thinking || undefined,
        toolCalls,
        usage,
        finishReason,
      }),
    );
  }

  await appendUsage(
    {
      ...base,
      i: usage?.input,
      o: usage?.output,
      cr: usage?.cacheRead,
      cw: usage?.cacheWrite,
      ok: failure === undefined,
      err: failure === undefined ? undefined : errorClass(502),
      ms: now() - startedAt,
    },
    { dir: opts.statsDir, now: base.t },
  );
  return true;
}

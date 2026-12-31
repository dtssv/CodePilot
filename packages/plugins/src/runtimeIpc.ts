// Wire protocol for out-of-process plugin runtimes. deps cross the boundary as
// snapshot + stubs: data members serialized, live objects as opaque handles,
// functions as RPC stubs. Reconstitution is keyed — the host starts from the
// real deps and accepts only data-member overrides, so a worker can never
// forge host capabilities.

const DEPS_DATA_KEYS = ["cwd", "sessionId", "systemPrompt", "promptCacheKey", "responseFormat", "agentMode"] as const;

/** Only these snapshot fields may be modified by plugin code and sent back;
 * identity/host location fields stay owned by the host. */
const DEPS_MUTABLE_DATA_KEYS = ["systemPrompt", "promptCacheKey", "responseFormat"] as const;

const DEPS_HANDLE_KEYS = ["provider", "tools", "artifacts", "permissions", "config", "advertisedToolNames"] as const;

export const DEPS_FN_KEYS = [
  "onEvent",
  "onUsage",
  "onRateLimit",
  "onTokenEstimate",
  "compactNow",
  "onWarmableRequest",
  "onPermissionRequest",
  "onModeSuggestionAlways",
] as const;

const DEPS_FN_KEY_SET = new Set<string>(DEPS_FN_KEYS);

/** Whether a worker-originated callback name is on the deps RPC allowlist. */
export function isAllowedDepsFn(name: unknown): name is (typeof DEPS_FN_KEYS)[number] {
  return typeof name === "string" && DEPS_FN_KEY_SET.has(name);
}

/** deps as it crosses the wire, either direction. */
export interface WireDeps {
  data: Record<string, unknown>;
  handles: string[];
  fns: string[];
  hasSignal: boolean;
}

/** Serialize the crossable shape of deps. Live objects degrade to opaque
 * handle names — a worker can pass them back but never inspect them. */
export function serializeDeps(deps: Record<string, unknown>): WireDeps {
  const data: Record<string, unknown> = {};
  for (const k of DEPS_DATA_KEYS) {
    if (deps[k] !== undefined) data[k] = deps[k];
  }
  const handles = DEPS_HANDLE_KEYS.filter((k) => deps[k] !== undefined);
  const fns = DEPS_FN_KEYS.filter((k) => typeof deps[k] === "function");
  return { data, handles, fns, hasSignal: deps.signal !== undefined };
}

/** Reconstitute real deps: start from the host's live deps, apply ONLY data
 * overrides the worker legitimately produced (spread-and-modify is the one
 * copy semantic). Function members and live objects always stay the host's —
 * the wire cannot influence them. */
export function reconstituteDeps(realDeps: Record<string, unknown>, wire: WireDeps): Record<string, unknown> {
  // The wire itself is adversarial — a worker crafts it wholesale. Only
  // mutable snapshot fields may override; identity fields (cwd/sessionId/
  // agentMode), live objects, and callbacks stay the host's originals.
  const safeData: Record<string, unknown> = {};
  const rawData = wire && typeof wire === "object" ? (wire as { data?: unknown }).data : undefined;
  const data = rawData && typeof rawData === "object" ? (rawData as Record<string, unknown>) : {};
  for (const k of DEPS_MUTABLE_DATA_KEYS) {
    if (data[k] !== undefined) safeData[k] = data[k];
  }
  return { ...realDeps, ...safeData };
}

/** Apply wire shape onto a worker-local facade: data members as values, fn
 * members as async RPC stubs, handles as frozen tokens. Spread-copying this
 * facade preserves every member, matching in-process semantics. */
export function buildDepsFacade(
  wire: WireDeps,
  callFn: (name: string, args: unknown[]) => Promise<unknown>,
  signal: AbortSignal | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...wire.data };
  for (const h of wire.handles) out[h] = Object.freeze({ __opaqueHandle: h });
  for (const f of wire.fns) {
    out[f] = (...args: unknown[]) => callFn(f, args);
  }
  if (wire.hasSignal) out.signal = signal;
  return out;
}

/** Reverse direction: serialize a facade the worker is handing back (e.g. the
 * deps argument of a runDefault/runTool callback). Only data survives — fn
 * stubs and opaque handles are already host-owned on the far side. */
export function facadeToWire(facade: Record<string, unknown>): WireDeps {
  const data: Record<string, unknown> = {};
  for (const k of DEPS_DATA_KEYS) {
    if (facade[k] !== undefined) data[k] = facade[k];
  }
  return {
    data,
    handles: DEPS_HANDLE_KEYS.filter((k) => facade[k] !== undefined),
    fns: DEPS_FN_KEYS.filter((k) => typeof facade[k] === "function"),
    hasSignal: facade.signal !== undefined,
  };
}

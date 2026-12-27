// Cache-miss attribution from the bytes that were actually sent.
// Prefix order is tools, then system, then history. Messages are framed one
// by one so an append-only history keeps the previous bytes as a prefix.

export type SentPrefixRegion = "tools" | "system" | "history" | "append" | "none";

export interface SentPrefixSnapshot {
  bytes: Uint8Array;
  toolsEnd: number;
  systemEnd: number;
}

export interface SentPrefixChange {
  region: SentPrefixRegion;
  offset: number;
}

/** Single cause vocabulary shared by live attribution (session notices) and
 * the cache-waste report (`analyzeCacheWaste`). */
export type CacheMissCause = "cold_start" | "idle_expiry" | "model_switch" | "compaction" | "tools" | "system" | "history" | "unknown";

export interface CacheAttribution {
  miss: boolean;
  cause?: CacheMissCause | undefined;
  detail: string;
  offset?: number | undefined;
}

const encoder = new TextEncoder();
const MIN_CACHEABLE_INPUT = 1024;
const MISS_RATIO = 0.2;
const SEP = encoder.encode("\n");

function jsonBytes(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value ?? null));
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Harness-generated volatile `<runtime_context>` system messages ride the
 * request tail for prefix-cache stability. They are not conversation history:
 * comparing raw message arrays would report a history rewrite every turn as
 * the harness note changes. Drop them before framing the stable prefix. */
function isRuntimeContextSystemMessage(message: unknown): boolean {
  if (!message || typeof message !== "object" || Array.isArray(message)) return false;
  const record = message as { role?: unknown; content?: unknown };
  if (record.role !== "system") return false;
  const text =
    typeof record.content === "string"
      ? record.content
      : Array.isArray(record.content)
        ? record.content
            .filter(
              (part): part is { type?: unknown; text?: string } =>
                !!part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string",
            )
            .map((part) => part.text ?? "")
            .join("\n")
        : "";
  return text.trimStart().startsWith("<runtime_context>");
}

function serializeMessages(messages: unknown): Uint8Array {
  if (!Array.isArray(messages)) return jsonBytes(messages ?? []);
  const stable = messages.filter((message) => !isRuntimeContextSystemMessage(message));
  const parts: Uint8Array[] = [];
  for (let i = 0; i < stable.length; i++) {
    if (i > 0) parts.push(SEP);
    parts.push(jsonBytes(stable[i]));
  }
  return concat(parts);
}

/** Canonical serialization of the cacheable request prefix. */
export function serializeSentPrefix(input: { tools?: unknown | undefined; system?: unknown | undefined; messages?: unknown | undefined }): SentPrefixSnapshot {
  const tools = jsonBytes(input.tools ?? []);
  const system = jsonBytes(input.system ?? "");
  const messages = serializeMessages(input.messages ?? []);
  const bytes = concat([tools, SEP, system, SEP, messages]);
  return {
    bytes,
    toolsEnd: tools.length,
    systemEnd: tools.length + SEP.length + system.length,
  };
}

function regionAt(snapshot: SentPrefixSnapshot, offset: number): Exclude<SentPrefixRegion, "append" | "none"> {
  if (offset < snapshot.toolsEnd) return "tools";
  if (offset < snapshot.systemEnd) return "system";
  return "history";
}

/** First differing byte between two sent prefixes. An append-only growth is
 * not a prefix break: the previous bytes remain a prefix of the next send. */
export function firstSentPrefixChange(prev: SentPrefixSnapshot, next: SentPrefixSnapshot): SentPrefixChange {
  const n = Math.min(prev.bytes.length, next.bytes.length);
  for (let i = 0; i < n; i++) {
    if (prev.bytes[i] !== next.bytes[i]) {
      return { region: regionAt(prev, i), offset: i };
    }
  }
  if (next.bytes.length > prev.bytes.length) {
    return { region: "append", offset: prev.bytes.length };
  }
  if (next.bytes.length < prev.bytes.length) {
    return {
      region: regionAt(prev, next.bytes.length),
      offset: next.bytes.length,
    };
  }
  return { region: "none", offset: prev.bytes.length };
}

/** Shared cause resolution for both live attribution and the waste report.
 * Physical priority: provider/model namespace change, expected compaction
 * rewrite, evidenced prefix region change, TTL expiry, otherwise unknown. */
export function resolveCacheMissCause(evidence: {
  providerChanged: boolean;
  compacted: boolean;
  sentPrefixChange?: SentPrefixChange | undefined;
  idleExpired: boolean;
}): { cause: Exclude<CacheMissCause, "cold_start">; offset?: number | undefined } {
  if (evidence.providerChanged) return { cause: "model_switch" };
  if (evidence.compacted) return { cause: "compaction" };
  const change = evidence.sentPrefixChange;
  if (change && (change.region === "tools" || change.region === "system" || change.region === "history")) {
    return { cause: change.region, offset: change.offset };
  }
  if (evidence.idleExpired) return { cause: "idle_expiry" };
  return { cause: "unknown" };
}

interface CacheTurnSignals {
  usage: {
    input: number;
    cacheRead?: number | undefined;
    cacheWrite?: number | undefined;
  };
  compactedSinceLastTurn: boolean;
  turnGapMs: number;
  providerKey: string;
  sentPrefix?: SentPrefixSnapshot | undefined;
}

export class CacheAttributionTracker {
  private last:
    | {
        cacheWrite: number;
        providerKey: string;
        sentPrefix?: SentPrefixSnapshot | undefined;
      }
    | undefined;

  constructor(private readonly cacheTtlMs: number) {}

  recordTurn(s: CacheTurnSignals): CacheAttribution {
    const cacheRead = s.usage.cacheRead ?? 0;
    const cacheWrite = s.usage.cacheWrite ?? 0;
    const prev = this.last;
    this.last = {
      cacheWrite,
      providerKey: s.providerKey,
      ...(s.sentPrefix !== undefined ? { sentPrefix: s.sentPrefix } : {}),
    };

    if (!prev) {
      return {
        miss: false,
        cause: "cold_start",
        detail: "first turn — cache cold by definition",
      };
    }

    const promptTotal = s.usage.input + (s.usage.cacheRead ?? 0) + (s.usage.cacheWrite ?? 0);
    const expectedHit = prev.cacheWrite >= MIN_CACHEABLE_INPUT && promptTotal >= MIN_CACHEABLE_INPUT;
    if (!expectedHit) {
      return {
        miss: false,
        detail: "below cacheable-input floor — hit expectation does not apply",
      };
    }
    const hitRatio = cacheRead / prev.cacheWrite;
    if (hitRatio >= MISS_RATIO) {
      return {
        miss: false,
        detail: `cache warm (hit ratio ${hitRatio.toFixed(2)})`,
      };
    }

    const change = prev.sentPrefix && s.sentPrefix ? firstSentPrefixChange(prev.sentPrefix, s.sentPrefix) : undefined;
    const verdict = resolveCacheMissCause({
      providerChanged: s.providerKey !== prev.providerKey,
      compacted: s.compactedSinceLastTurn,
      ...(change !== undefined ? { sentPrefixChange: change } : {}),
      idleExpired: s.turnGapMs >= this.cacheTtlMs,
    });
    switch (verdict.cause) {
      case "model_switch":
        return {
          miss: true,
          cause: verdict.cause,
          detail: `provider/model switched (${prev.providerKey} → ${s.providerKey}) — cache namespace invalidated`,
        };
      case "compaction":
        return {
          miss: true,
          cause: verdict.cause,
          detail: "transmission-prefix rewrite by compaction since last turn — miss is expected and correct",
        };
      case "tools":
      case "system":
      case "history":
        return {
          miss: true,
          cause: verdict.cause,
          detail: `sent prefix first differed at byte ${verdict.offset ?? 0} in ${verdict.cause}`,
          offset: verdict.offset,
        };
      case "idle_expiry":
        return {
          miss: true,
          cause: verdict.cause,
          detail: `turn gap ${Math.round(s.turnGapMs / 1000)}s exceeded cache TTL ${Math.round(this.cacheTtlMs / 1000)}s — natural eviction, no drift`,
        };
      default:
        return {
          miss: true,
          cause: "unknown",
          detail: `cache read collapsed to ${cacheRead} of ${prev.cacheWrite} written with no evidenced cause — investigate provider behavior`,
        };
    }
  }
}

// Lazy cache for history attachments offloaded by the protocol layer. Only
// mounted transcript rows request their bytes, so reopening a media-heavy
// session paints quickly and fetches full payloads on demand.

import type { CodepilotClient } from "../protocol/client.js";

type Loaded = { mediaType: string; base64: string } | null;

const MAX_CACHED = 64;
const MAX_CACHED_CHARS = 32 * 1024 * 1024;
const cache = new Map<string, Loaded>();
const inflight = new Map<string, Promise<Loaded>>();
let cachedChars = 0;

function cacheResult(key: string, result: Loaded): void {
  const previous = cache.get(key);
  if (previous) cachedChars -= previous.base64.length;
  cache.delete(key);
  cache.set(key, result);
  cachedChars += result?.base64.length ?? 0;
  while ((cache.size > MAX_CACHED || cachedChars > MAX_CACHED_CHARS) && cache.size > 0) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const dropped = cache.get(oldest);
    cachedChars -= dropped?.base64.length ?? 0;
    cache.delete(oldest);
  }
}

export function fetchHistoryMediaData(client: CodepilotClient, sessionId: string, mediaId: string): Promise<Loaded> {
  const key = `${sessionId}:${mediaId}`;
  if (cache.has(key)) {
    const hit = cache.get(key) ?? null;
    cache.delete(key);
    cache.set(key, hit);
    return Promise.resolve(hit);
  }
  const pending = inflight.get(key);
  if (pending) return pending;
  const promise = client
    .sessionMedia(sessionId, mediaId)
    .catch(() => null)
    .then((result) => {
      inflight.delete(key);
      cacheResult(key, result);
      return result;
    });
  inflight.set(key, promise);
  return promise;
}

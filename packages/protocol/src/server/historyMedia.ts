// Content-addressed store for inline history media. Resume/history payloads
// replace large base64 attachments with a short `mediaId` the client fetches
// lazily; the authoritative event log keeps its inline bytes untouched.

import { createHash } from "node:crypto";
import type { Event } from "@codepilot/contracts/events.js";
import type { ImageAttachment } from "@codepilot/contracts/blocks.js";

const MIN_OFFLOAD_BYTES = 1_024;
const MAX_STORE_BYTES = 128 * 1024 * 1024;

interface StoredMedia {
  mediaType: string;
  base64: string;
  bytes: number;
}

const mediaStore = new Map<string, StoredMedia>();
let storedBytes = 0;

function remember(id: string, mediaType: string, base64: string): void {
  const existing = mediaStore.get(id);
  if (existing) {
    mediaStore.delete(id);
    mediaStore.set(id, existing);
    return;
  }
  const bytes = base64.length;
  mediaStore.set(id, { mediaType, base64, bytes });
  storedBytes += bytes;
  while (storedBytes > MAX_STORE_BYTES && mediaStore.size > 0) {
    const oldest = mediaStore.entries().next().value as [string, StoredMedia] | undefined;
    if (!oldest) break;
    mediaStore.delete(oldest[0]);
    storedBytes -= oldest[1].bytes;
  }
}

export function historyMediaId(mediaType: string, base64: string): string {
  return createHash("sha256").update(`${mediaType}\u0000${base64}`).digest("hex").slice(0, 24);
}

/** Replace large inline image attachments on the wire copy with content ids.
 * The source events are never mutated, so the live session/model keeps bytes. */
export function offloadHistoryEventsMedia(events: Event[]): Event[] {
  let anyEventChanged = false;
  const out = events.map((event) => {
    if (event.type !== "message" && event.type !== "tool_result") return event;
    const images = (event as { images?: ImageAttachment[] | undefined }).images;
    if (!Array.isArray(images) || images.length === 0) return event;
    let anyImageChanged = false;
    const mapped = images.map((image) => {
      if (!image || typeof image.base64 !== "string" || image.base64.length < MIN_OFFLOAD_BYTES || image.mediaId) return image;
      const id = historyMediaId(image.mediaType, image.base64);
      remember(id, image.mediaType, image.base64);
      anyImageChanged = true;
      return { ...image, base64: "", mediaId: id };
    });
    if (!anyImageChanged) return event;
    anyEventChanged = true;
    return { ...event, images: mapped };
  });
  return anyEventChanged ? out : events;
}

export function getHistoryMedia(id: string): { mediaType: string; base64: string } | undefined {
  if (!/^[a-f0-9]{24}$/.test(id)) return undefined;
  const found = mediaStore.get(id);
  if (!found) return undefined;
  mediaStore.delete(id);
  mediaStore.set(id, found);
  return { mediaType: found.mediaType, base64: found.base64 };
}

/** Test seam: drop the process-local media cache. */
export function clearHistoryMediaStore(): void {
  mediaStore.clear();
  storedBytes = 0;
}

// Image offload/rehydrate for session persistence. Large inline image base64
// moves to the content-addressed artifact store before the JSONL append, so
// the session log stays slim; loading rehydrates best-effort.

import type { ImageAttachment } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import type { ContentReplacementHost, ImageStoreHost } from "./hostTypes.js";

/** Threshold above which an inline image is offloaded to an artifact. */
const IMAGE_OFFLOAD_BYTES = 8 * 1024;

/** Return a disk-serialisable copy of `e` with large `images[].base64`
 * replaced by `{ mediaType, ref }`, plus the list of offloads performed (ref
 * + original byte size) so the caller can record content_replacement audit
 * events. Small images stay inline. Non-image events pass through unchanged
 * (by reference — no copy cost) with an empty offload list. */
export async function offloadEventImages(host: ImageStoreHost, e: Event): Promise<{ event: Event; offloads: Array<{ ref: string; bytes: number }> }> {
  const imgs = (e as { images?: ImageAttachment[] | undefined }).images;
  if (!Array.isArray(imgs) || imgs.length === 0) return { event: e, offloads: [] };
  let changed = false;
  const offloads: Array<{ ref: string; bytes: number }> = [];
  const mapped = await Promise.all(
    imgs.map(async (img) => {
      if (!img.base64 || img.base64.length < IMAGE_OFFLOAD_BYTES) return img;
      try {
        const bytes = Buffer.byteLength(img.base64, "utf-8");
        const ref = await host.artifacts.write(img.base64, `image/${img.mediaType}`);
        changed = true;
        offloads.push({ ref, bytes });
        return {
          mediaType: img.mediaType,
          ref,
          ...(img.displayOnly ? { displayOnly: true } : {}),
        } as unknown as ImageAttachment;
      } catch {
        return img; // best-effort: keep inline if the store write fails
      }
    }),
  );
  if (!changed) return { event: e, offloads: [] };
  return { event: { ...e, images: mapped } as Event, offloads };
}

/** Rehydrate any offloaded `{ mediaType, ref }` images back to base64 after
 * loading from disk, so the in-memory transcript is complete. Best-effort:
 * a missing artifact leaves a placeholder note rather than crashing resume. */
export async function rehydrateEventImages(host: ImageStoreHost, e: Event): Promise<Event> {
  const imgs = (
    e as {
      images?:
        | Array<{
            mediaType: string;
            base64?: string | undefined;
            ref?: string | undefined;
            displayOnly?: boolean | undefined;
          }>
        | undefined;
    }
  ).images;
  if (!Array.isArray(imgs) || imgs.length === 0) return e;
  let changed = false;
  const mapped = await Promise.all(
    imgs.map(async (img) => {
      if (img.base64 || !img.ref) return img;
      const keep = img.displayOnly ? { displayOnly: true } : {};
      try {
        const base64 = await host.artifacts.read(img.ref);
        changed = true;
        return { mediaType: img.mediaType, base64, ...keep };
      } catch {
        changed = true;
        return { mediaType: img.mediaType, base64: "", ...keep }; // artifact gone
      }
    }),
  );
  if (!changed) return e;
  return { ...e, images: mapped } as Event;
}

/** Append a `content_replacement` audit record for each payload moved to the
 * artifact store while persisting `e`: the images just offloaded (passed in),
 * plus a tool_result that already carries an `artifactRef` from an upstream
 * spill. Best-effort — a failed audit never blocks the canonical write. */
export async function recordContentReplacements(
  host: ContentReplacementHost,
  e: Event,
  imageOffloads: Array<{ ref: string; bytes: number }>,
  persist: (e: Event) => Promise<void>,
): Promise<void> {
  const records: Array<Extract<Event, { type: "content_replacement" }>> = [];
  for (const off of imageOffloads) {
    records.push({
      type: "content_replacement",
      ownerId: (e as { id?: string | undefined }).id ?? host.id,
      target: "image",
      artifactRef: off.ref,
      bytes: off.bytes,
    });
  }
  if (e.type === "tool_result" && e.artifactRef) {
    // The full payload's authoritative size is the stored artifact's size;
    // the inline content is only the head+tail stub.
    const bytes = (await host.artifacts.size(e.artifactRef)) ?? Buffer.byteLength(e.content, "utf-8");
    records.push({
      type: "content_replacement",
      ownerId: e.toolCallId,
      target: "tool_result",
      artifactRef: e.artifactRef,
      bytes,
      tool: e.name,
    });
  }
  for (const rec of records) {
    host.appendEvent(rec);
    await persist(rec).catch(() => undefined);
    // Notify subscribers so a live UI can render it quietly. Non-model, not a
    // transcript row — clients surface it as an advisory (like micro-fold).
    host.notify(rec);
  }
}

export function eventHasOffloadedImages(e: Event): boolean {
  const imgs = (
    e as {
      images?: Array<{ base64?: string | undefined; ref?: string | undefined }> | undefined;
    }
  ).images;
  if (!Array.isArray(imgs) || imgs.length === 0) return false;
  return imgs.some((img) => !img.base64 && !!img.ref);
}

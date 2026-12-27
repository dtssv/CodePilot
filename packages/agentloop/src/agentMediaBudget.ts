// Per-turn media budget. Text results are capped by the aggregate tool-result
// budget; media attachments need their own ceiling because a fan of
// read_image/PDF reads in one turn otherwise enters the context unbounded.
// Over-budget media is dropped before first send (never rewritten mid-run),
// and the result text is amended so the model is not told a media block it
// never received was attached — the on-disk path stays the retrieval route.

import { mediaTokenEstimate } from "@codepilot/context/tokens.js";

/** Conservative per-turn media token ceiling (~20 images or PDF pages). */
export const MAX_MEDIA_TOKENS_PER_MESSAGE = 32_000;

interface MediaAttachment {
  mediaType?: string | undefined;
  base64?: string | undefined;
  /** UI-only media never reaches the wire, so it costs no budget. */
  displayOnly?: boolean | undefined;
}

interface MediaResult {
  content: string;
  name: string;
  images?: MediaAttachment[] | undefined;
}

/** Drop media blocks that exceed the per-turn token budget, in call order:
 * earlier results keep their media, later ones lose the overflow. The result
 * text always states plainly when media was omitted and points back at the
 * on-disk path named in the original content. Pure: inputs are copied. */
export function enforceMediaBudget<T extends MediaResult>(items: readonly T[], budget = MAX_MEDIA_TOKENS_PER_MESSAGE): T[] {
  const out = items.map((i) => ({ ...i }));
  let spent = 0;
  for (const item of out) {
    if (!item.images || item.images.length === 0) continue;
    const kept: MediaAttachment[] = [];
    let dropped = 0;
    for (const media of item.images) {
      const cost = media.displayOnly ? 0 : mediaTokenEstimate(media.mediaType, media.base64 ?? "");
      if (spent + cost <= budget) {
        spent += cost;
        kept.push(media);
      } else {
        dropped++;
      }
    }
    if (dropped === 0) continue;
    item.images = kept.length > 0 ? kept : undefined;
    const note =
      `[media omitted: ${dropped} attachment(s) exceeded the per-turn media budget ` +
      `of ${budget.toLocaleString()} tokens — the media was NOT attached to this turn. ` +
      `The file remains on disk at the path above; re-read it with read_image/read_file ` +
      `(or a smaller crop) when it is actually needed.]`;
    item.content = `${note}\n${item.content}`;
  }
  return out;
}

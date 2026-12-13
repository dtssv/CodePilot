// Vision input sizing for user-attached images at prompt admission: one
// posture for idle, steering and follow-up turns.

import type { ImageAttachment } from "@codepilot/contracts/blocks.js";
import { maybeDownsampleImage, mediaTypeForImageBuffer } from "@codepilot/tools/imageDownsample.js";
import { MAX_IMAGE_BYTES } from "@codepilot/tools/read_image.js";

/** Vision input sizing for user-attached images, applied once at prompt
 * admission so idle, steering and follow-up turns share one posture: pixels
 * beyond the vision cap cost tokens without adding information the model can
 * use, and oversize byte strings risk provider rejection. The resized image
 * is both what the model sees and what the transcript keeps — persisting the
 * original would bloat the log while never reaching the wire. Best-effort:
 * any failure keeps the original attachment rather than dropping content. */
export async function downsamplePromptImages(images: ImageAttachment[]): Promise<ImageAttachment[]> {
  if (images.length === 0) return images;
  return await Promise.all(
    images.map(async (img) => {
      if (!img.base64) return img;
      try {
        const buf = Buffer.from(img.base64, "base64");
        const scaled = await maybeDownsampleImage(buf, "attachment.png", MAX_IMAGE_BYTES);
        if (!scaled.downscaled) return img;
        return {
          ...img,
          base64: scaled.buf.toString("base64"),
          mediaType: mediaTypeForImageBuffer(scaled.buf, img.mediaType),
        };
      } catch {
        return img;
      }
    }),
  );
}

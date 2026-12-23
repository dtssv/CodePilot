// image_gen: generate an image from a text prompt, or edit/transform existing
// image(s) when inputs are supplied, via a configurable image model
// (config.imageGen). Registered only when that endpoint is configured.
// Generation takes tens of seconds on current image models, so the call
// spawns a background job and returns immediately; completion is steered
// back into the loop automatically. Output lands in the workspace (default
// `generated-images/`).

import { z } from "zod";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { ToolDef } from "@codepilot/toolkernel/types.js";
import { loadMediaRef, prepareMediaGenOutput, resolveMediaEndpoint } from "./mediaGen.js";
import { probeImageDimensions } from "./imageDownsample.js";
import type { ImageGenConfig } from "@codepilot/contracts/config.js";
import { editImage, generateImage, type ImageGenEndpoint } from "@codepilot/providers/image.js";
import { spawnImageJob } from "./imageJobs.js";

const schema = z.object({
  prompt: z.string().describe("Required. Text description of the image to generate or the edit to apply."),
  // Not an enum: the endpoint/model is configurable (`config.imageGen`), and
  // only `gpt-image-1` is limited to its three presets. Pinning those here
  // would reject other models' sizes (2048x2048, 1792x1024, …) and force a
  // second out-of-band resize. Pass `WxH` through as-is and let the provider
  // reject what it does not support — the tool already surfaces HTTP errors.
  size: z
    .string()
    .regex(/^(auto|\d{1,5}x\d{1,5})$/, "expected `auto` or WIDTHxHEIGHT, e.g. 1024x1024")
    .optional()
    .describe(
      "Image size as `WIDTHxHEIGHT` (e.g. 1024x1024, 2048x2048) or `auto`. Passed to the " +
        "image endpoint as-is; gpt-image-1 itself only accepts 1024x1024, 1536x1024 and 1024x1536.",
    ),
  quality: z.enum(["low", "medium", "high", "auto"]).optional().describe("Quality hint."),
  style: z
    .enum(["vivid", "natural"])
    .optional()
    .describe("Optional style hint: vivid (hyper-real/dramatic) or natural (more realistic)."),
  background: z.enum(["transparent", "opaque", "auto"]).optional().describe("Background."),
  watermark: z
    .boolean()
    .optional()
    .describe(
      "Whether the generated image carries a visible watermark. Defaults to false — watermark-free — " +
        "unless the user explicitly asks for a watermark. Honored only by endpoints that support it " +
        "(seedream, qwen-image, most relays); strict endpoints ignore it.",
    ),
  count: z
    .number()
    .int()
    .min(1)
    .max(10)
    .optional()
    .describe(
      "How many candidate images to produce in this call. Honor the exact number the user asked for; " +
        "when they did not specify, generate 4 so they can pick. Each image is billed — cost scales linearly.",
    ),
  output_dir: z
    .string()
    .optional()
    .describe("Output directory (relative to cwd). Defaults to `generated-images/`."),
  image1: z
    .string()
    .optional()
    .describe("First input image for image-to-image editing: a local path or http(s) URL. When set, performs an edit instead of a fresh generation."),
  image2: z.string().optional().describe("Optional second input image. Use with image1."),
  image3: z.string().optional().describe("Optional third input image. Use with image1 and image2."),
});

/** Build the resolved endpoint from config, or null when not usable. */
export function resolveImageEndpoint(cfg: ImageGenConfig | undefined): ImageGenEndpoint | null {
  return resolveMediaEndpoint(cfg, "gpt-image-1");
}

function extForMedia(mediaType: string): string {
  if (mediaType.includes("jpeg")) return ".jpg";
  if (mediaType.includes("webp")) return ".webp";
  return ".png";
}

export const imageGenTool: ToolDef<typeof schema> & { config?: ImageGenConfig } = {
  name: "image_gen",
  exposure: "deferred",
  description:
    "Generate an image from a text description, or edit/transform existing image(s) when `image1` is provided. " +
    "Only call this when the user asks you to create or edit an image; if you think an image would help but the " +
    "user did not ask, ask them first. Image generation uses a separate image model and may incur additional " +
    "cost — tell the user about the likely credit/cost before generating. " +
    "When the user wants any change to an image that already exists — one you generated or one they provide — " +
    "edit it: pass the image as `image1` and describe the change in `prompt`. Never answer a change request by " +
    "re-generating from text alone: generation is stochastic, so a fresh call discards the exact composition " +
    "the user already saw. " +
    "It runs in the background: the call starts a job and returns right away, and you are notified automatically " +
    "when the image is saved, with its path. Never poll, sleep, or check for the file while you wait.",
  inputSchema: schema,
  permission: "write",
  permissionDomain: { kind: "multi-target" },
  interrupt: { behavior: "cancel", termination: "cooperative", graceMs: 5_000 },
  async execute(input, ctx) {
    const endpoint = resolveImageEndpoint(this.config);
    if (!endpoint) {
      return {
        content:
          "image generation is not configured. Set `imageGen.baseURL` and `imageGen.apiKey` in your CodePilot config to enable it.",
        isError: true,
      };
    }
    if (!input.prompt?.trim()) {
      return { content: "prompt is required", isError: true };
    }

    const inputRefs = [input.image1, input.image2, input.image3].filter(
      (x): x is string => typeof x === "string" && x.trim().length > 0,
    );

    const prepared = await prepareMediaGenOutput(ctx, input.output_dir, "generated-images", "image", ".png");
    if (!prepared.ok) return prepared.error;
    const stemRel = prepared.stemRel;

    const count = input.count ?? 4;
    const action = inputRefs.length > 0 ? "edit" : "generation";
    const job = spawnImageJob(ctx.cwd, {
      prompt: input.prompt,
      ...(ctx.sessionId ? { ownerSessionId: ctx.sessionId } : {}),
      outputRel: stemRel,
      work: async (jobId) => {
        const mediaReq = {
          prompt: input.prompt,
          size: input.size,
          quality: input.quality,
          background: input.background,
          watermark: input.watermark ?? false,
          n: count,
        };
        const result =
          inputRefs.length > 0
            ? await editImage(endpoint, {
                ...mediaReq,
                images: await Promise.all(inputRefs.map((r) => loadMediaRef(r, ctx.cwd))),
              })
            : await generateImage(endpoint, { ...mediaReq, style: input.style });
        const resultPaths: string[] = [];
        let dims: { width: number; height: number } | null = null;
        for (let i = 0; i < result.images.length; i++) {
          const img = result.images[i]!;
          const ext = extForMedia(img.mediaType);
          // Candidates share one stem; the index suffix only appears when
          // there is more than one, keeping single-image paths clean.
          const fileRel =
            result.images.length > 1
              ? `${stemRel}-${jobId}-${i + 1}${ext}`
              : `${stemRel}-${jobId}${ext}`;
          const abs = resolve(ctx.cwd, fileRel);
          const buf = Buffer.from(img.base64, "base64");
          if (!dims) dims = probeImageDimensions(buf);
          await mkdir(dirname(abs), { recursive: true });
          await writeFile(abs, buf);
          resultPaths.push(fileRel);
        }
        return {
          resultPaths,
          ...(dims ? { width: dims.width, height: dims.height } : {}),
        };
      },
    });

    return {
      content:
        `Image ${action} started as background job ${job.id} (${count} candidate${count === 1 ? "" : "s"}, output \`${stemRel}-*\`). ` +
        "You will be notified automatically when it completes — do not poll or check for the file.",
    };
  },
};

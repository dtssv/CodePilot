// image_gen: generate an image from a text prompt, or edit/transform existing
// image(s) when inputs are supplied, via a configurable image model
// (config.imageGen). Registered only when that endpoint is configured.
// Generation takes tens of seconds on current image models, so the call
// spawns a background job and returns immediately; completion is steered
// back into the loop automatically. Output lands in the workspace (default
// `generated-images/`).

import { z } from "zod";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ToolDef } from "./types.js";
import { guardDeliveryWrite, guardPath } from "./_shared.js";
import { probeImageDimensions } from "./imageDownsample.js";
import type { ImageGenConfig } from "../types.js";
import { editImage, generateImage, type ImageGenEndpoint } from "../providers/image.js";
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
  if (!cfg || cfg.enabled === false) return null;
  const baseURL = cfg.baseURL?.trim();
  const apiKey = cfg.apiKey?.trim();
  if (!baseURL || !apiKey) return null;
  return { baseURL, apiKey, model: cfg.model?.trim() || "gpt-image-1" };
}

async function loadInputImage(ref: string, ctx: { cwd: string }): Promise<string> {
  if (/^https?:\/\//i.test(ref)) {
    const res = await fetch(ref);
    if (!res.ok) throw new Error(`failed to fetch input image ${ref}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.toString("base64");
  }
  const buf = await readFile(resolve(ctx.cwd, ref));
  return buf.toString("base64");
}

function extForMedia(mediaType: string): string {
  if (mediaType.includes("jpeg")) return ".jpg";
  if (mediaType.includes("webp")) return ".webp";
  return ".png";
}

export const imageGenTool: ToolDef<typeof schema> & { config?: ImageGenConfig } = {
  name: "image_gen",
  description:
    "Generate an image from a text description, or edit/transform existing image(s) when `image1` is provided. " +
    "Only call this when the user asks you to create or edit an image; if you think an image would help but the " +
    "user did not ask, ask them first. Image generation uses a separate image model and may incur additional " +
    "cost — tell the user about the likely credit/cost before generating. " +
    "It runs in the background: the call starts a job and returns right away, and you are notified automatically " +
    "when the image is saved, with its path. Never poll, sleep, or check for the file while you wait.",
  inputSchema: schema,
  permission: "write",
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

    const outDir = input.output_dir?.trim() || "generated-images";
    const inputRefs = [input.image1, input.image2, input.image3].filter(
      (x): x is string => typeof x === "string" && x.trim().length > 0,
    );

    // Permission and destination validation happen synchronously, at call
    // time — a job that fails its write guard minutes later would waste the
    // whole generation spend.
    const guard = await guardPath(ctx, outDir, "write");
    if (guard) return guard;
    const stemRel = join(outDir, `image-${Date.now()}`);
    const delivery = await guardDeliveryWrite(ctx, `${stemRel}.png`);
    if (delivery) return delivery;

    const action = inputRefs.length > 0 ? "edit" : "generation";
    const job = spawnImageJob(ctx.cwd, {
      prompt: input.prompt,
      outputRel: stemRel,
      work: async (jobId) => {
        let result: { base64: string; mediaType: string };
        if (inputRefs.length > 0) {
          const images = await Promise.all(inputRefs.map((r) => loadInputImage(r, ctx)));
          result = await editImage(endpoint, {
            prompt: input.prompt,
            size: input.size,
            quality: input.quality,
            background: input.background,
            images,
          });
        } else {
          result = await generateImage(endpoint, {
            prompt: input.prompt,
            size: input.size,
            quality: input.quality,
            style: input.style,
            background: input.background,
          });
        }
        const ext = extForMedia(result.mediaType);
        const fileRel = `${stemRel}-${jobId}${ext}`;
        const abs = resolve(ctx.cwd, fileRel);
        const buf = Buffer.from(result.base64, "base64");
        const dims = probeImageDimensions(buf);
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, buf);
        return {
          resultPath: fileRel,
          ...(dims ? { width: dims.width, height: dims.height } : {}),
        };
      },
    });

    return {
      content:
        `Image ${action} started as background job ${job.id} (output \`${stemRel}-*\`). ` +
        "You will be notified automatically when it completes — do not poll or check for the file.",
    };
  },
};

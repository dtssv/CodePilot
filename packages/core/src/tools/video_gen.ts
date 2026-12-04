// video_gen: generate a video from a text prompt, optionally starting on a
// given image, via a configurable video endpoint (config.videoGen). Like
// image_gen the call spawns a background job and returns immediately — but
// video generation is slower still (minutes), so the background semantics
// matter even more here. Completion is steered back automatically.

import { z } from "zod";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { ToolDef } from "./types.js";
import { guardDeliveryWrite, guardPath } from "./_shared.js";
import type { ImageGenConfig } from "../types.js";
import { generateVideo, type VideoGenEndpoint } from "../providers/video.js";
import { spawnImageJob } from "./imageJobs.js";

const schema = z.object({
  prompt: z.string().describe(
    "Required. What happens in the video: subject, action, camera movement, style, and any dialogue or sound.",
  ),
  seconds: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Clip length in seconds. Unset uses the model's default; longer clips cost more."),
  size: z
    .string()
    .regex(/^(\d{1,5}x\d{1,5}|auto)$/, "expected `auto` or WIDTHxHEIGHT, e.g. 1280x720")
    .optional()
    .describe("Output size as `WIDTHxHEIGHT` (e.g. 1280x720, 720x1280) or `auto`. Passed through as-is."),
  start_image: z
    .string()
    .optional()
    .describe(
      "Image the video starts on exactly: a local path (relative to cwd or absolute) or http(s) URL. Turns the call into image-to-video.",
    ),
  end_image: z
    .string()
    .optional()
    .describe(
      "Image the video ends on exactly: a local path or http(s) URL. Models that support end anchors interpolate toward it.",
    ),
  reference1: z
    .string()
    .optional()
    .describe("Reference asset (image/video/audio) guiding subject, style, motion or voice — local path or http(s) URL. Not shown as-is."),
  reference2: z.string().optional().describe("Optional second reference asset. Use with reference1."),
  reference3: z.string().optional().describe("Optional third reference asset. Use with reference1 and reference2."),
  output_dir: z
    .string()
    .optional()
    .describe("Output directory (relative to cwd). Defaults to `generated-videos/`."),
});

/** Build the resolved endpoint from config, or null when not usable. */
export function resolveVideoEndpoint(cfg: ImageGenConfig | undefined): VideoGenEndpoint | null {
  if (!cfg || cfg.enabled === false) return null;
  const baseURL = cfg.baseURL?.trim();
  const apiKey = cfg.apiKey?.trim();
  if (!baseURL || !apiKey) return null;
  return { baseURL, apiKey, model: cfg.model?.trim() || "sora-2" };
}

async function loadMediaRef(ref: string, cwd: string): Promise<string> {
  if (/^https?:\/\//i.test(ref)) {
    const res = await fetch(ref);
    if (!res.ok) throw new Error(`failed to fetch media ${ref}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer()).toString("base64");
  }
  return (await readFile(resolve(cwd, ref))).toString("base64");
}

function extForMedia(mediaType: string): string {
  if (mediaType.includes("webm")) return ".webm";
  if (mediaType.includes("quicktime")) return ".mov";
  return ".mp4";
}

export const videoGenTool: ToolDef<typeof schema> & { config?: ImageGenConfig } = {
  name: "video_gen",
  description:
    "Generate a video from a text description, optionally starting or ending on given images and guided by reference assets. Only call this when the " +
    "user asks for a video — videos are slow and expensive, so tell the user about the likely cost first. " +
    "It runs in the background: the call starts a job and returns right away, and you are notified automatically " +
    "when the video is saved, with its path. Never poll, sleep, or check for the file while you wait.",
  inputSchema: schema,
  permission: "write",
  async execute(input, ctx) {
    const endpoint = resolveVideoEndpoint(this.config);
    if (!endpoint) {
      return {
        content:
          "video generation is not configured. Set `videoGen.baseURL` and `videoGen.apiKey` in your CodePilot config to enable it.",
        isError: true,
      };
    }
    if (!input.prompt?.trim()) {
      return { content: "prompt is required", isError: true };
    }

    const outDir = input.output_dir?.trim() || "generated-videos";
    // Same reasoning as image_gen: permission/destination failures must
    // surface synchronously rather than after minutes of paid generation.
    const guard = await guardPath(ctx, outDir, "write");
    if (guard) return guard;
    const stemRel = join(outDir, `video-${Date.now()}`);
    const delivery = await guardDeliveryWrite(ctx, `${stemRel}.mp4`);
    if (delivery) return delivery;

    const job = spawnImageJob(ctx.cwd, {
      prompt: input.prompt,
      outputRel: stemRel,
      kind: "video",
      work: async (jobId) => {
        const startImage = input.start_image ? await loadMediaRef(input.start_image, ctx.cwd) : undefined;
        const endImage = input.end_image ? await loadMediaRef(input.end_image, ctx.cwd) : undefined;
        const refInputs = [input.reference1, input.reference2, input.reference3].filter(
          (x): x is string => typeof x === "string" && x.trim().length > 0,
        );
        const references = await Promise.all(refInputs.map((r) => loadMediaRef(r, ctx.cwd)));
        const result = await generateVideo(endpoint, {
          prompt: input.prompt,
          ...(input.seconds !== undefined ? { seconds: input.seconds } : {}),
          ...(input.size ? { size: input.size } : {}),
          ...(startImage ? { startImage } : {}),
          ...(endImage ? { endImage } : {}),
          ...(references.length > 0 ? { references } : {}),
        });
        const fileRel = `${stemRel}-${jobId}${extForMedia(result.mediaType)}`;
        const abs = resolve(ctx.cwd, fileRel);
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, result.bytes);
        return { resultPath: fileRel };
      },
    });

    return {
      content:
        `Video generation started as background job ${job.id} (output \`${stemRel}-*\`). ` +
        "You will be notified automatically when it completes — do not poll or check for the file.",
    };
  },
};

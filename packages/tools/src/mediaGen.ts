// mediaGen: mechanics shared by the image_gen and video_gen tools — endpoint
// resolution, media-ref loading, and the synchronous output validation both
// run before spawning their background generation job. Generation parameters
// and provider calls stay in each tool; what lives here is only what must not
// drift: how an endpoint config becomes a usable endpoint, how refs become
// base64, and the permission/destination guard order.

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { toPosixPath } from "@codepilot/paths/posixPath.js";
import type { ImageGenConfig } from "@codepilot/contracts/config.js";
import type { ToolContext, ToolResult } from "@codepilot/toolkernel/types.js";
import { guardDeliveryWrite, guardPath } from "./_shared.js";

/** Build the resolved endpoint from config, or null when not usable. */
export function resolveMediaEndpoint(
  cfg: ImageGenConfig | undefined,
  defaultModel: string,
): { baseURL: string; apiKey: string; model: string } | null {
  if (!cfg || cfg.enabled === false) return null;
  const baseURL = cfg.baseURL?.trim();
  const apiKey = cfg.apiKey?.trim();
  if (!baseURL || !apiKey) return null;
  return { baseURL, apiKey, model: cfg.model?.trim() || defaultModel };
}

/** Load a media reference (http(s) URL or local path) as base64. */
export async function loadMediaRef(ref: string, cwd: string): Promise<string> {
  if (/^https?:\/\//i.test(ref)) {
    const res = await fetch(ref);
    if (!res.ok) throw new Error(`failed to fetch media ${ref}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer()).toString("base64");
  }
  return (await readFile(resolve(cwd, ref))).toString("base64");
}

export type MediaGenOutput = { ok: true; stemRel: string } | { ok: false; error: ToolResult };

/**
 * Validate output permission and destination synchronously, at call time — a
 * job that fails its write guard minutes later would waste the whole
 * generation spend. Returns the output stem (no extension) for the job's
 * result file, or the guard failure to return to the caller.
 */
export async function prepareMediaGenOutput(
  ctx: ToolContext,
  outDirInput: string | undefined,
  defaultDir: string,
  stemPrefix: string,
  probeExt: string,
): Promise<MediaGenOutput> {
  const outDir = outDirInput?.trim() || defaultDir;
  const guard = await guardPath(ctx, outDir, "write");
  if (guard) return { ok: false, error: guard };
  // The stem becomes the job's persisted/steered result reference: posix
  // separators keep it valid inside the shell dialects the model actually
  // uses (git-bash, WSL) as well as in session logs and client links.
  const stemRel = toPosixPath(join(outDir, `${stemPrefix}-${Date.now()}`));
  const delivery = await guardDeliveryWrite(ctx, `${stemRel}${probeExt}`);
  if (delivery) return { ok: false, error: delivery };
  return { ok: true, stemRel };
}

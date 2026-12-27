// Image generation adapter. Talks to any OpenAI-images-compatible endpoint
// (OpenAI `gpt-image-1` or a compatible gateway) over the standard
// `/images/generations` and `/images/edits` routes. Kept separate from the
// chat providers: image generation uses a different model/account and a
// different response shape (base64 image payloads, not a token stream).

import { fetchWithRetry } from "./retry.js";

interface ImageGenRequest {
  prompt: string;
  size?: string | undefined;
  quality?: string | undefined;
  style?: string | undefined;
  background?: string | undefined;
  /** Visible-watermark switch for endpoints that support it (seedream,
   * qwen-image and most OpenAI-images-compatible relays all take a top-level
   * boolean `watermark`). Seedream watermarks by DEFAULT, so callers pass
   * false explicitly rather than omitting the field. Strict endpoints
   * (OpenAI proper) reject unknown parameters — those are retried without
   * the field automatically, see {@link isUnknownWatermarkError}. */
  watermark?: boolean | undefined;
  /** Base64 (no data-URL prefix) input images for image-to-image editing. */
  images?: string[] | undefined;
  /** Number of candidate images to generate in one call. Passed through to
   * the endpoint as `n`; cost scales linearly with the count. */
  n?: number | undefined;
  signal?: AbortSignal | undefined;
}

interface ImageGenResult {
  /** One entry per generated candidate, in response order — raw base64 image
   * bytes (no data-URL prefix). */
  images: Array<{ base64: string; mediaType: string }>;
}

export interface ImageGenEndpoint {
  baseURL: string;
  apiKey: string;
  model: string;
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

function pickImages(json: unknown): ImageGenResult {
  const data = (
    json as {
      data?: Array<{ b64_json?: string | undefined; url?: string | undefined }> | undefined;
    }
  )?.data;
  const items = Array.isArray(data) ? data : [];
  const images = items
    .filter((item) => typeof item?.b64_json === "string" && item.b64_json.length > 0)
    .map((item) => ({
      base64: item.b64_json as string,
      mediaType: "image/png",
    }));
  if (images.length > 0) return { images };
  // Some gateways return a URL instead of inline base64. We don't fetch it
  // here — surface a clear error so the caller can report it. Inline base64
  // is the portable path (works for remote/web clients too).
  if (items[0]?.url) {
    throw new Error("image endpoint returned a URL instead of inline base64; set response_format=b64_json or use a gateway that returns base64");
  }
  throw new Error("image endpoint returned no image data");
}

/**
 * True when a 400 complains specifically about the `watermark` field being
 * unknown. OpenAI-proper image routes validate parameters strictly and
 * answer `400 Unknown parameter: 'watermark'`; seedream/qwen/relay endpoints
 * accept the field, so the first attempt always carries it and only a
 * strict-endpoint rejection pays one cheap retry — nothing against a
 * generation that takes tens of seconds.
 */
function isUnknownWatermarkError(status: number, text: string): boolean {
  return status === 400 && /watermark/i.test(text) && /unknown|unrecognized|unsupported|not\s+permitted|unexpected/i.test(text);
}

/** Generate an image from a text prompt (text-to-image). */
export async function generateImage(endpoint: ImageGenEndpoint, req: ImageGenRequest): Promise<ImageGenResult> {
  const body: Record<string, unknown> = {
    model: endpoint.model,
    prompt: req.prompt,
    n: req.n ?? 1,
    response_format: "b64_json",
  };
  if (req.size) body.size = req.size;
  if (req.quality) body.quality = req.quality;
  if (req.style) body.style = req.style;
  if (req.background) body.background = req.background;

  const post = (withWatermark: boolean) => {
    const payload = { ...body };
    if (withWatermark && req.watermark !== undefined) payload.watermark = req.watermark;
    return fetchWithRetry(
      joinUrl(endpoint.baseURL, "images/generations"),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${endpoint.apiKey}`,
        },
        body: JSON.stringify(payload),
        ...(req.signal ? { signal: req.signal } : {}),
      },
      { signal: req.signal },
    );
  };

  let res = await post(true);
  if (!res.ok) {
    // No prefix here — the tool layer owns the "image … failed:" wording.
    const text = await safeText(res);
    if (req.watermark !== undefined && isUnknownWatermarkError(res.status, text)) {
      res = await post(false);
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${await safeText(res)}`);
    } else {
      throw new Error(`HTTP ${res.status}: ${text}`);
    }
  }
  return pickImages(await res.json());
}

/** Edit/transform existing image(s) with a text instruction (image-to-image).
 * Uses multipart/form-data as the OpenAI images/edits route expects. */
export async function editImage(endpoint: ImageGenEndpoint, req: ImageGenRequest): Promise<ImageGenResult> {
  const buildForm = (withWatermark: boolean) => {
    const form = new FormData();
    form.set("model", endpoint.model);
    form.set("prompt", req.prompt);
    form.set("n", String(req.n ?? 1));
    form.set("response_format", "b64_json");
    if (req.size) form.set("size", req.size);
    if (req.quality) form.set("quality", req.quality);
    if (req.background) form.set("background", req.background);
    if (withWatermark && req.watermark !== undefined) form.set("watermark", String(req.watermark));
    (req.images ?? []).forEach((b64, i) => {
      const bytes = Uint8Array.from(Buffer.from(b64, "base64"));
      const blob = new Blob([bytes], { type: "image/png" });
      // OpenAI accepts a single `image` or an `image[]` array for multi-image.
      form.append(req.images && req.images.length > 1 ? "image[]" : "image", blob, `image-${i}.png`);
    });
    return form;
  };

  const post = (withWatermark: boolean) =>
    fetchWithRetry(
      joinUrl(endpoint.baseURL, "images/edits"),
      {
        method: "POST",
        headers: { authorization: `Bearer ${endpoint.apiKey}` },
        body: buildForm(withWatermark),
        ...(req.signal ? { signal: req.signal } : {}),
      },
      { signal: req.signal },
    );

  let res = await post(true);
  if (!res.ok) {
    const text = await safeText(res);
    if (req.watermark !== undefined && isUnknownWatermarkError(res.status, text)) {
      res = await post(false);
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${await safeText(res)}`);
    } else {
      throw new Error(`HTTP ${res.status}: ${text}`);
    }
  }
  return pickImages(await res.json());
}

async function safeText(res: Response): Promise<string> {
  try {
    const t = await res.text();
    return t.slice(0, 500);
  } catch {
    return "<no body>";
  }
}

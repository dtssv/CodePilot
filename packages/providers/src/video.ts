// Video generation adapter for OpenAI-videos-compatible endpoints. Unlike the
// images route, video generation is server-side asynchronous: create returns
// a job object, the status endpoint is polled until terminal, and the bytes
// come from a separate content route. The whole poll loop lives inside the
// caller's background job — this module is a stateless protocol client.

import { fetchWithRetry } from "./retry.js";

export interface VideoGenEndpoint {
  baseURL: string;
  apiKey: string;
  model: string;
}

interface VideoGenRequest {
  prompt: string;
  /** Duration in seconds — passed as a string because the API expects one. */
  seconds?: number | undefined;
  /** WxH or aspect-style size string, passed through verbatim. */
  size?: string | undefined;
  /** Visible-watermark switch for endpoints that support it (seedance-family
   * and most relays take a boolean `watermark`; some watermark by default, so
   * callers pass false explicitly rather than omitting the field). Strict
   * endpoints reject unknown parameters — those are retried without the
   * field automatically, same contract as the image adapter. */
  watermark?: boolean | undefined;
  /** Base64 (no data-URL prefix) first-frame image for image-to-video. */
  startImage?: string | undefined;
  /** Base64 final frame — models that support end anchors interpolate to it. */
  endImage?: string | undefined;
  /** Base64 reference media guiding subject/style/motion without appearing as-is. */
  references?: string[] | undefined;
  signal?: AbortSignal | undefined;
  /** Status poll cadence override — short clips and tests need faster than 5s. */
  pollIntervalMs?: number | undefined;
}

interface VideoJob {
  id: string;
  status: "queued" | "in_progress" | "completed" | "failed" | string;
  error?: { message?: string | undefined } | undefined;
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

function headers(apiKey: string): Record<string, string> {
  return { authorization: `Bearer ${apiKey}` };
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 500);
  } catch {
    return "<no body>";
  }
}

/**
 * True when a 400 complains specifically about the `watermark` field being
 * unknown — the strict-endpoint signature that triggers one retry without
 * the field. Kept identical in shape to the image adapter's rule.
 */
function isUnknownWatermarkError(status: number, text: string): boolean {
  return status === 400 && /watermark/i.test(text) && /unknown|unrecognized|unsupported|not\s+permitted|unexpected/i.test(text);
}

async function createVideoJob(endpoint: VideoGenEndpoint, req: VideoGenRequest): Promise<string> {
  // multipart like the edits route: the start frame rides as input_reference.
  const buildForm = (withWatermark: boolean) => {
    const form = new FormData();
    form.set("model", endpoint.model);
    form.set("prompt", req.prompt);
    if (req.seconds !== undefined) form.set("seconds", String(req.seconds));
    if (req.size) form.set("size", req.size);
    if (withWatermark && req.watermark !== undefined) form.set("watermark", String(req.watermark));
    if (req.startImage) {
      const bytes = Uint8Array.from(Buffer.from(req.startImage, "base64"));
      form.append("input_reference", new Blob([bytes], { type: "image/png" }), "start.png");
    }
    if (req.endImage) {
      const bytes = Uint8Array.from(Buffer.from(req.endImage, "base64"));
      form.append("end_reference", new Blob([bytes], { type: "image/png" }), "end.png");
    }
    (req.references ?? []).forEach((b64, i) => {
      const bytes = Uint8Array.from(Buffer.from(b64, "base64"));
      form.append("reference_assets", new Blob([bytes]), `reference-${i}`);
    });
    return form;
  };
  const post = (withWatermark: boolean) =>
    fetchWithRetry(
      joinUrl(endpoint.baseURL, "videos"),
      {
        method: "POST",
        headers: headers(endpoint.apiKey),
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
  const job = (await res.json()) as Partial<VideoJob>;
  if (!job.id) throw new Error("video endpoint returned no job id");
  return job.id;
}

async function pollVideoJob(endpoint: VideoGenEndpoint, id: string, signal?: AbortSignal): Promise<VideoJob> {
  const res = await fetchWithRetry(joinUrl(endpoint.baseURL, `videos/${id}`), { headers: headers(endpoint.apiKey), ...(signal ? { signal } : {}) }, { signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await safeText(res)}`);
  return (await res.json()) as VideoJob;
}

/** Download the finished video bytes. */
async function downloadVideo(endpoint: VideoGenEndpoint, id: string, signal?: AbortSignal): Promise<{ bytes: Buffer; mediaType: string }> {
  const res = await fetchWithRetry(
    joinUrl(endpoint.baseURL, `videos/${id}/content`),
    { headers: headers(endpoint.apiKey), ...(signal ? { signal } : {}) },
    { signal },
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await safeText(res)}`);
  const mediaType = res.headers.get("content-type")?.split(";")[0]?.trim() || "video/mp4";
  return { bytes: Buffer.from(await res.arrayBuffer()), mediaType };
}

const POLL_LADDER_MS = [1000, 2000, 3000, 5000, 8000];
const POLL_CAP_MS = 10_000;
/** Server-side generation of minutes-long video can itself take minutes; the
 * cap matches the image tool's 30-minute outer bound so a stuck queue slot
 * fails rather than hanging the background job forever. */
const POLL_TIMEOUT_MS = 30 * 60 * 1000;

/** Generate a video end-to-end: create the server job, poll to terminal,
 * download the bytes. Throws on server-side failure or timeout. */
export async function generateVideo(endpoint: VideoGenEndpoint, req: VideoGenRequest): Promise<{ bytes: Buffer; mediaType: string }> {
  const id = await createVideoJob(endpoint, req);
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let polls = 0;
  for (;;) {
    if (Date.now() > deadline) {
      throw new Error(`video generation timed out after ${Math.round(POLL_TIMEOUT_MS / 60000)} minutes`);
    }
    const job = await pollVideoJob(endpoint, id, req.signal);
    if (job.status === "completed") return await downloadVideo(endpoint, id, req.signal);
    if (job.status === "failed") {
      throw new Error(job.error?.message ? `server-side failure: ${job.error.message}` : "server-side failure");
    }
    polls += 1;
    const wait = req.pollIntervalMs ?? Math.min(POLL_LADDER_MS[Math.min(polls - 1, POLL_LADDER_MS.length - 1)]!, POLL_CAP_MS);
    await new Promise((r) => setTimeout(r, wait));
  }
}

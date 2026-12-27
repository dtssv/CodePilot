// video_gen: protocol client flow (create → poll → download), background job
// semantics, sync validation, and the start-image upload path.

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, realpathSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { videoGenTool } from "../src/videoGen.js";
import { onImageJobCompletion, type ImageJobMeta } from "../src/imageJobs.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

function makeCtx(cwd: string): ToolContext {
  return {
    cwd,
    signal: undefined,
    async artifact() {
      return "art_x";
    },
    async readArtifact() {
      return "";
    },
  };
}

const toolWithEndpoint = () => ({
  ...videoGenTool,
  config: { baseURL: "https://vid.example/v1", apiKey: "k" },
});

function tmp(): string {
  return mkdtempSync(join(realpathSync(tmpdir()), "vid-"));
}

/** Script the video endpoint: POST creates job j1, polls flip completed on
 * the Nth GET, content serves bytes. Records the request order. */
function stubVideoApi(opts?: { failJob?: boolean; pollsBeforeDone?: number }) {
  const calls: string[] = [];
  let polls = 0;
  const needed = opts?.pollsBeforeDone ?? 2;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/videos") && init?.method === "POST") {
      calls.push("create");
      return new Response(JSON.stringify({ id: "j1", status: "queued" }), {
        status: 200,
      });
    }
    if (u.endsWith("/videos/j1")) {
      polls += 1;
      calls.push(`poll${polls}`);
      const done = polls >= needed;
      const status = opts?.failJob && done ? "failed" : done ? "completed" : "in_progress";
      const body: Record<string, unknown> = { id: "j1", status };
      if (status === "failed") body.error = { message: "content policy" };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (u.endsWith("/videos/j1/content")) {
      calls.push("download");
      return new Response(Buffer.from("fake-video-bytes"), {
        status: 200,
        headers: { "content-type": "video/mp4" },
      });
    }
    return new Response("not found", { status: 404 });
  });
  return calls;
}

async function runAndAwait(
  input: Record<string, unknown>,
  cwd: string,
): Promise<{
  start: { content?: string; isError?: boolean };
  meta: ImageJobMeta;
}> {
  const completion = new Promise<ImageJobMeta>((res) => {
    const off = onImageJobCompletion(cwd, (meta) => {
      off();
      res(meta);
    });
  });
  const start = (await toolWithEndpoint().execute(input, makeCtx(cwd))) as {
    content?: string;
    isError?: boolean;
  };
  const meta = await completion;
  return { start, meta };
}

describe("video_gen tool", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("runs the full create → poll → download protocol inside the job", async () => {
    const calls = stubVideoApi();
    const dir = tmp();
    try {
      const { meta } = await runAndAwait({ prompt: "waves crashing" }, dir);
      expect(meta.status).toBe("done");
      expect(meta.kind).toBe("video");
      // The poll loop really iterated before completion — no shortcut path.
      expect(calls).toEqual(["create", "poll1", "poll2", "download"]);
      expect(meta.resultPaths).toHaveLength(1);
      expect(meta.resultPaths![0]).toMatch(/generated-videos\/video-\d+-[0-9a-f]{8}\.mp4/);
      expect(readFileSync(join(dir, meta.resultPaths![0]!)).toString()).toBe("fake-video-bytes");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns immediately rather than blocking on server-side generation", async () => {
    vi.stubGlobal("fetch", () => new Promise<Response>(() => undefined));
    const dir = tmp();
    const completion = new Promise<ImageJobMeta>((res) => {
      const off = onImageJobCompletion(dir, (m) => {
        off();
        res(m);
      });
    });
    try {
      const start = (await toolWithEndpoint().execute({ prompt: "timelapse" }, makeCtx(dir))) as {
        content?: string;
      };
      expect(start.content).toMatch(/background job [0-9a-f]{8}/);
      expect(start.content).toContain("do not poll");
      void completion.catch(() => undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("server-side job failure surfaces in the completion meta", async () => {
    stubVideoApi({ failJob: true });
    const dir = tmp();
    try {
      const { start, meta } = await runAndAwait({ prompt: "x" }, dir);
      expect(start.isError).toBeFalsy();
      expect(meta.status).toBe("failed");
      expect(meta.error).toContain("content policy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes seconds/size verbatim and uploads the start image", async () => {
    const bodies: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/videos") && init?.method === "POST") {
        // FormData: read the text fields.
        const form = init.body as FormData;
        bodies.push(`seconds=${form.get("seconds")},size=${form.get("size")},ref=${form.get("input_reference") !== null}`);
        return new Response(JSON.stringify({ id: "j1", status: "completed" }), {
          status: 200,
        });
      }
      if (u.endsWith("/videos/j1/content")) {
        return new Response(Buffer.from("v"), {
          status: 200,
          headers: { "content-type": "video/mp4" },
        });
      }
      return new Response(JSON.stringify({ id: "j1", status: "completed" }), {
        status: 200,
      });
    });
    const dir = tmp();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "frame.png"), Buffer.from("png-bytes"));
    try {
      const { meta } = await runAndAwait(
        {
          prompt: "animate",
          seconds: 8,
          size: "1280x720",
          start_image: "frame.png",
        },
        dir,
      );
      expect(meta.status).toBe("done");
      expect(bodies[0]).toBe("seconds=8,size=1280x720,ref=true");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uploads end frame and reference assets as multipart parts", async () => {
    const seen: Record<string, boolean> = {};
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/videos") && init?.method === "POST") {
        const form = init.body as FormData;
        seen.end = form.get("end_reference") !== null;
        seen.refs = form.getAll("reference_assets").length === 2;
        seen.start = form.get("input_reference") !== null;
        return new Response(JSON.stringify({ id: "j1", status: "completed" }), {
          status: 200,
        });
      }
      if (u.endsWith("/videos/j1/content")) {
        return new Response(Buffer.from("v"), {
          status: 200,
          headers: { "content-type": "video/mp4" },
        });
      }
      return new Response(JSON.stringify({ id: "j1", status: "completed" }), {
        status: 200,
      });
    });
    const dir = tmp();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "a.png"), Buffer.from("a"));
    writeFileSync(join(dir, "b.png"), Buffer.from("b"));
    writeFileSync(join(dir, "c.png"), Buffer.from("c"));
    try {
      const { meta } = await runAndAwait(
        {
          prompt: "morph",
          start_image: "a.png",
          end_image: "b.png",
          reference1: "c.png",
          reference2: "a.png",
        },
        dir,
      );
      expect(meta.status).toBe("done");
      expect(seen).toEqual({ end: true, refs: true, start: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("poll cadence backs off instead of hammering the status route", async () => {
    // Five in-progress polls before completion: with a flat 1s cadence the
    // test would finish in ~5s; the ladder stretches later waits. We assert
    // the SEQUENCE of waits is non-decreasing by timing the polls.
    const stamps: number[] = [];
    let polls = 0;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/videos") && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "j1", status: "queued" }), {
          status: 200,
        });
      }
      if (u.endsWith("/videos/j1")) {
        polls += 1;
        stamps.push(Date.now());
        const status = polls >= 4 ? "completed" : "in_progress";
        return new Response(JSON.stringify({ id: "j1", status }), {
          status: 200,
        });
      }
      if (u.endsWith("/videos/j1/content")) {
        return new Response(Buffer.from("v"), {
          status: 200,
          headers: { "content-type": "video/mp4" },
        });
      }
      return new Response("nf", { status: 404 });
    });
    const dir = tmp();
    try {
      const { meta } = await runAndAwait({ prompt: "x" }, dir);
      expect(meta.status).toBe("done");
      expect(polls).toBe(4);
      // Gaps between consecutive polls: 1s then 2s then 3s (±timing slack).
      const gaps = stamps.slice(1).map((t, i) => t - stamps[i]!);
      expect(gaps[0]!).toBeGreaterThanOrEqual(900);
      expect(gaps[1]!).toBeGreaterThanOrEqual(gaps[0]!);
      expect(gaps[2]!).toBeGreaterThanOrEqual(gaps[1]!);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("sends watermark:false by default in the create form", async () => {
    let seen: string | null = null;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/videos") && init?.method === "POST") {
        seen = String((init.body as FormData).get("watermark"));
        return new Response(JSON.stringify({ id: "j1", status: "queued" }), {
          status: 200,
        });
      }
      if (u.endsWith("/videos/j1")) {
        return new Response(JSON.stringify({ id: "j1", status: "completed" }), {
          status: 200,
        });
      }
      if (u.endsWith("/videos/j1/content")) {
        return new Response(Buffer.from("v"), {
          status: 200,
          headers: { "content-type": "video/mp4" },
        });
      }
      return new Response("nf", { status: 404 });
    });
    const dir = tmp();
    try {
      const { meta } = await runAndAwait({ prompt: "waves" }, dir);
      expect(meta.status).toBe("done");
      expect(seen).toBe("false");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("forwards watermark:true when the user asks for one", async () => {
    let seen: string | null = null;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/videos") && init?.method === "POST") {
        seen = String((init.body as FormData).get("watermark"));
        return new Response(JSON.stringify({ id: "j1", status: "queued" }), {
          status: 200,
        });
      }
      if (u.endsWith("/videos/j1")) {
        return new Response(JSON.stringify({ id: "j1", status: "completed" }), {
          status: 200,
        });
      }
      if (u.endsWith("/videos/j1/content")) {
        return new Response(Buffer.from("v"), {
          status: 200,
          headers: { "content-type": "video/mp4" },
        });
      }
      return new Response("nf", { status: 404 });
    });
    const dir = tmp();
    try {
      const { meta } = await runAndAwait({ prompt: "waves", watermark: true }, dir);
      expect(meta.status).toBe("done");
      expect(seen).toBe("true");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries without the field when a strict endpoint rejects it as unknown", async () => {
    const forms: FormData[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/videos") && init?.method === "POST") {
        const form = init.body as FormData;
        forms.push(form);
        if (form.get("watermark") !== null) {
          return new Response(
            JSON.stringify({
              error: { message: "Unknown parameter: 'watermark'" },
            }),
            { status: 400 },
          );
        }
        return new Response(JSON.stringify({ id: "j1", status: "queued" }), {
          status: 200,
        });
      }
      if (u.endsWith("/videos/j1")) {
        return new Response(JSON.stringify({ id: "j1", status: "completed" }), {
          status: 200,
        });
      }
      if (u.endsWith("/videos/j1/content")) {
        return new Response(Buffer.from("v"), {
          status: 200,
          headers: { "content-type": "video/mp4" },
        });
      }
      return new Response("nf", { status: 404 });
    });
    const dir = tmp();
    try {
      const { meta } = await runAndAwait({ prompt: "waves" }, dir);
      expect(meta.status).toBe("done");
      expect(forms).toHaveLength(2);
      expect(forms[0]!.get("watermark")).toBe("false");
      expect(forms[1]!.get("watermark")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not retry on an unrelated create 400 — the original error surfaces", async () => {
    let creates = 0;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/videos") && init?.method === "POST") {
        creates++;
        return new Response(JSON.stringify({ error: { message: "bad size" } }), { status: 400 });
      }
      return new Response("nf", { status: 404 });
    });
    const dir = tmp();
    try {
      const { meta } = await runAndAwait({ prompt: "waves" }, dir);
      expect(meta.status).toBe("failed");
      expect(meta.error).toContain("bad size");
      expect(creates).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("unconfigured endpoint and empty prompt fail synchronously with no job", async () => {
    const dir = tmp();
    try {
      const bare = await videoGenTool.execute({ prompt: "x" }, makeCtx(dir));
      expect(bare.isError).toBe(true);
      expect(bare.content).toContain("not configured");
      const empty = await toolWithEndpoint().execute({ prompt: " " }, makeCtx(dir));
      expect(empty.isError).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

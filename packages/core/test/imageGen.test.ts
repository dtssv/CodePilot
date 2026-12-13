// image_gen tool: schema validation, background job semantics (immediate
// return + completion listener), output file shape, and failure surfacing.

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, realpathSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageGenTool } from "@codepilot/tools/image_gen.js";
import { onImageJobCompletion, listImageJobs, type ImageJobMeta } from "@codepilot/tools/imageJobs.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";

/** Fake PNG (signature + IHDR only — enough for the dimension probe). */
function fakePng(w: number, h: number): string {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "ascii");
  ihdr.writeUInt32BE(w, 8);
  ihdr.writeUInt32BE(h, 12);
  return Buffer.concat([sig, ihdr]).toString("base64");
}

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
  ...imageGenTool,
  config: { baseURL: "https://img.example/v1", apiKey: "k" },
});

/** Execute the tool and await the job it spawned, in a cwd no other test uses. */
async function runAndAwait(
  input: Record<string, unknown>,
  cwd: string,
): Promise<{ start: { content?: string; isError?: boolean }; meta: ImageJobMeta }> {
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
  if (start.isError) return { start, meta: undefined as never };
  const meta = await completion;
  return { start, meta };
}

function tmp(): string {
  return mkdtempSync(join(realpathSync(tmpdir()), "img-"));
}

describe("image_gen tool", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("constrains style/size/quality/background to the provider enums", () => {
    const s = imageGenTool.inputSchema;
    expect(s.safeParse({ prompt: "x", style: "hand-painted illustration" }).success).toBe(false);
    expect(s.safeParse({ prompt: "x", style: "natural" }).success).toBe(true);
    expect(s.safeParse({ prompt: "x", style: "vivid" }).success).toBe(true);
    expect(s.safeParse({ prompt: "x", size: "1536x1024" }).success).toBe(true);
    expect(s.safeParse({ prompt: "x", quality: "ultra" }).success).toBe(false);
    expect(s.safeParse({ prompt: "x", quality: "high" }).success).toBe(true);
    expect(s.safeParse({ prompt: "x", background: "transparent" }).success).toBe(true);
    expect(s.safeParse({ prompt: "x", background: "striped" }).success).toBe(false);
  });

  it("returns immediately with a job id instead of blocking on generation", async () => {
    // The endpoint never answers within the test — a synchronous tool would
    // hang; the background one must resolve while the fetch is still pending.
    vi.stubGlobal("fetch", () => new Promise<Response>(() => undefined));
    const dir = tmp();
    try {
      const start = (await toolWithEndpoint().execute({ prompt: "a cat" }, makeCtx(dir))) as {
        content?: string;
        isError?: boolean;
      };
      expect(start.isError).toBeFalsy();
      expect(start.content).toMatch(/background job [0-9a-f]{8}/);
      expect(start.content).toContain("do not poll");
      expect(listImageJobs(dir).some((j) => j.status === "running")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("completion writes the file with real extension and reports dimensions", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ data: [{ b64_json: fakePng(640, 480) }] }), { status: 200 }),
    );
    const dir = tmp();
    try {
      const { start, meta } = await runAndAwait({ prompt: "a cat" }, dir);
      expect(start.isError).toBeFalsy();
      expect(meta.status).toBe("done");
      expect(meta.width).toBe(640);
      expect(meta.height).toBe(480);
      expect(meta.resultPath).toMatch(/generated-images\/image-\d+-[0-9a-f]{8}\.png/);
      const written = readFileSync(join(dir, meta.resultPath!));
      expect(written.length).toBeGreaterThan(0);
      expect(readdirSync(join(dir, "generated-images"))).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes any WxH size through to the endpoint verbatim", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ data: [{ b64_json: fakePng(2048, 2048) }] }), {
        status: 200,
      });
    });
    const dir = tmp();
    try {
      const { meta } = await runAndAwait({ prompt: "a cat", size: "2048x2048" }, dir);
      expect(meta.status).toBe("done");
      expect(body?.size).toBe("2048x2048");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("provider rejections surface in the completion meta, not the tool result", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ error: { message: "invalid style" } }), { status: 400 }),
    );
    const dir = tmp();
    try {
      const { start, meta } = await runAndAwait({ prompt: "a cat", style: "vivid" }, dir);
      // The call itself succeeded — the failure belongs to the background job.
      expect(start.isError).toBeFalsy();
      expect(meta.status).toBe("failed");
      expect(meta.error).toContain("HTTP 400");
      expect(meta.error).toContain("invalid style");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("edit path uploads input images and hits the edits route", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ data: [{ b64_json: fakePng(100, 100) }] }), {
        status: 200,
      });
    });
    const dir = tmp();
    try {
      // A local input image: write one first so loadInputImage can read it.
      const srcPng = join(dir, "src.png");
      writeFileSync(srcPng, Buffer.from(fakePng(10, 10), "base64"));
      const { meta } = await runAndAwait({ prompt: "make it blue", image1: "src.png" }, dir);
      expect(meta.status).toBe("done");
      expect(urls.some((u) => u.includes("/images/edits"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("unconfigured endpoint and empty prompt still fail synchronously", async () => {
    const dir = tmp();
    try {
      const bare = await imageGenTool.execute({ prompt: "x" }, makeCtx(dir));
      expect(bare.isError).toBe(true);
      expect(bare.content).toContain("not configured");
      const empty = await toolWithEndpoint().execute({ prompt: "  " }, makeCtx(dir));
      expect(empty.isError).toBe(true);
      // No job leaked for either failure.
      expect(listImageJobs(dir)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

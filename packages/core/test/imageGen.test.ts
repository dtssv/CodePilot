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
      expect(meta.resultPaths).toHaveLength(1);
      expect(meta.resultPaths![0]).toMatch(/generated-images\/image-\d+-[0-9a-f]{8}\.png/);
      const written = readFileSync(join(dir, meta.resultPaths![0]!));
      expect(written.length).toBeGreaterThan(0);
      expect(readdirSync(join(dir, "generated-images"))).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("defaults to four candidates and writes each to its own indexed file", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          data: [
            { b64_json: fakePng(640, 480) },
            { b64_json: fakePng(640, 480) },
            { b64_json: fakePng(640, 480) },
            { b64_json: fakePng(640, 480) },
          ],
        }),
        { status: 200 },
      );
    });
    const dir = tmp();
    try {
      const { start, meta } = await runAndAwait({ prompt: "a cat" }, dir);
      expect(start.content).toContain("4 candidates");
      expect(body?.n).toBe(4);
      expect(meta.status).toBe("done");
      expect(meta.resultPaths).toHaveLength(4);
      for (const [i, p] of meta.resultPaths!.entries()) {
        expect(p).toMatch(new RegExp(`generated-images/image-\\d+-[0-9a-f]{8}-${i + 1}\\.png`));
        expect(readFileSync(join(dir, p)).length).toBeGreaterThan(0);
      }
      expect(readdirSync(join(dir, "generated-images"))).toHaveLength(4);
      expect(meta.width).toBe(640);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("honors an explicit count over the default", async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({ data: [{ b64_json: fakePng(100, 100) }, { b64_json: fakePng(100, 100) }] }),
        { status: 200 },
      );
    });
    const dir = tmp();
    try {
      const { meta } = await runAndAwait({ prompt: "a cat", count: 2 }, dir);
      expect(body?.n).toBe(2);
      expect(meta.resultPaths).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a single returned candidate keeps the clean unindexed filename", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ data: [{ b64_json: fakePng(640, 480) }] }), { status: 200 }),
    );
    const dir = tmp();
    try {
      const { meta } = await runAndAwait({ prompt: "a cat", count: 1 }, dir);
      expect(meta.resultPaths).toHaveLength(1);
      // No `-N` candidate index after the job id when there is only one file.
      // Assert the exact positive shape, anchored: a negative match against
      // the indexed pattern is probabilistic — whenever the random job id is
      // all digits, the timestamp tail plus id mimics `<hex8>-<digits>` and a
      // negative assertion flakes.
      expect(meta.resultPaths![0]).toMatch(/generated-images\/image-\d+-[0-9a-f]{8}\.png$/);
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

  it('sends watermark:false by default so seedream-family endpoints skip theirs', async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ data: [{ b64_json: fakePng(64, 64) }] }), {
        status: 200,
      });
    });
    const dir = tmp();
    try {
      const { meta } = await runAndAwait({ prompt: 'a cat' }, dir);
      expect(meta.status).toBe('done');
      expect(body?.watermark).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards watermark:true when the user asks for one', async () => {
    let body: Record<string, unknown> | undefined;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ data: [{ b64_json: fakePng(64, 64) }] }), {
        status: 200,
      });
    });
    const dir = tmp();
    try {
      const { meta } = await runAndAwait({ prompt: 'a cat', watermark: true }, dir);
      expect(meta.status).toBe('done');
      expect(body?.watermark).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries without the field when a strict endpoint rejects it as unknown', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const parsed = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(parsed);
      if ('watermark' in parsed) {
        return new Response(
          JSON.stringify({ error: { message: "Unknown parameter: 'watermark'" } }),
          { status: 400 },
        );
      }
      return new Response(JSON.stringify({ data: [{ b64_json: fakePng(64, 64) }] }), {
        status: 200,
      });
    });
    const dir = tmp();
    try {
      const { meta } = await runAndAwait({ prompt: 'a cat' }, dir);
      expect(meta.status).toBe('done');
      expect(bodies).toHaveLength(2);
      expect(bodies[0]?.watermark).toBe(false);
      expect('watermark' in (bodies[1] ?? {})).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not retry on an unrelated 400 — the original error surfaces', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', async () => {
      calls++;
      return new Response(JSON.stringify({ error: { message: 'prompt rejected' } }), {
        status: 400,
      });
    });
    const dir = tmp();
    try {
      const { meta } = await runAndAwait({ prompt: 'a cat' }, dir);
      expect(meta.status).toBe('failed');
      expect(meta.error).toContain('prompt rejected');
      expect(calls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('edit path carries the watermark field as multipart form data', async () => {
    let seen: string | null = null;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const form = init.body as FormData;
      seen = String(form.get('watermark'));
      return new Response(JSON.stringify({ data: [{ b64_json: fakePng(64, 64) }] }), {
        status: 200,
      });
    });
    const dir = tmp();
    try {
      writeFileSync(join(dir, 'src.png'), Buffer.from(fakePng(10, 10), 'base64'));
      const { meta } = await runAndAwait({ prompt: 'make it blue', image1: 'src.png' }, dir);
      expect(meta.status).toBe('done');
      expect(seen).toBe('false');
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

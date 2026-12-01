// image_gen tool: schema validation (provider enums), the single-prefix error
// path, and the WxH note in the success message (saves the model a probe round).

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { imageGenTool } from "../src/tools/image_gen.js";
import type { ToolContext } from "../src/tools/types.js";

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

describe("image_gen tool", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("constrains style/size/quality/background to the provider enums", () => {
    const s = imageGenTool.inputSchema;
    // The gateway rejects free-form style strings (HTTP 400) — fail at the schema.
    expect(s.safeParse({ prompt: "x", style: "hand-painted illustration" }).success).toBe(false);
    expect(s.safeParse({ prompt: "x", style: "natural" }).success).toBe(true);
    expect(s.safeParse({ prompt: "x", style: "vivid" }).success).toBe(true);
    // size is no longer pinned to gpt-image-1's presets — see the next test.
    expect(s.safeParse({ prompt: "x", size: "1536x1024" }).success).toBe(true);
    expect(s.safeParse({ prompt: "x", quality: "ultra" }).success).toBe(false);
    expect(s.safeParse({ prompt: "x", quality: "high" }).success).toBe(true);
    expect(s.safeParse({ prompt: "x", background: "transparent" }).success).toBe(true);
    expect(s.safeParse({ prompt: "x", background: "striped" }).success).toBe(false);
  });

  it("passes any WxH size through instead of pinning provider presets", async () => {
    // The endpoint model is configurable, so a model other than gpt-image-1 may
    // accept sizes the presets never covered. Rejecting them here would force
    // the caller to generate and then resize out-of-band.
    const s = imageGenTool.inputSchema;
    for (const size of ["2048x2048", "1792x1024", "512x512", "auto"]) {
      expect(s.safeParse({ prompt: "x", size }).success).toBe(true);
    }
    // Still constrained to a `WxH` shape — not free-form text.
    expect(s.safeParse({ prompt: "x", size: "big" }).success).toBe(false);
    expect(s.safeParse({ prompt: "x", size: "1024*1024" }).success).toBe(false);
    expect(s.safeParse({ prompt: "x", size: "10x" }).success).toBe(false);

    let body: Record<string, unknown> | undefined;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ data: [{ b64_json: fakePng(2048, 2048) }] }), {
        status: 200,
      });
    });
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "img-"));
    try {
      const r = await toolWithEndpoint().execute(
        { prompt: "a cat", size: "2048x2048" },
        makeCtx(dir),
      );
      expect(r.isError).toBeFalsy();
      // Reaches the endpoint verbatim rather than being coerced to a preset.
      expect(body?.size).toBe("2048x2048");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports the actual dimensions in the success message", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ data: [{ b64_json: fakePng(640, 480) }] }), { status: 200 }),
    );
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "img-"));
    try {
      const r = await toolWithEndpoint().execute({ prompt: "a cat" }, makeCtx(dir));
      expect(r.isError).toBeFalsy();
      expect(r.content).toContain("(640x480)");
      expect(r.content).toMatch(/generated-images\/image-\d+\.png/);
      // A display copy rides the tool result for inline chat rendering —
      // flagged displayOnly so it never re-enters the model's context.
      expect(r.images).toHaveLength(1);
      expect(r.images![0]!.displayOnly).toBe(true);
      expect(r.images![0]!.mediaType).toBe("image/png");
      expect(Buffer.from(r.images![0]!.base64, "base64").length).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("surfaces a provider rejection with a single failure prefix", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ error: { message: "invalid style" } }), { status: 400 }),
    );
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "img-"));
    try {
      const r = await toolWithEndpoint().execute(
        { prompt: "a cat", style: "vivid" },
        makeCtx(dir),
      );
      expect(r.isError).toBe(true);
      expect(r.content).toContain("HTTP 400");
      expect((r.content.match(/image generation failed:/g) ?? []).length).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

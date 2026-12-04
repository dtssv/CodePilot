// End-to-end steering integration: an image job finishing in a session's cwd
// lands a formatted notice on the session's steering queue — the channel the
// agent loop drains into the next turn. Covers both the done and failed shapes.

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "../src/session/session.js";
import { imageGenTool } from "../src/tools/image_gen.js";
import { onImageJobCompletion } from "../src/tools/imageJobs.js";
import type { ToolContext } from "../src/tools/types.js";
import type { SessionOptions } from "../src/types.js";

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

type SteerHost = { steeringQueue: Array<{ source: string; text: string }> };

async function waitForSteer(session: unknown, timeoutMs = 4000): Promise<string> {
  const host = session as unknown as SteerHost;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const hit = host.steeringQueue?.find((s) => s.text.includes("Image job"));
    if (hit) return hit.text;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("no image-job steer landed on the session steering queue");
}

describe("image job completion steering", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a done job steers the saved path and dimensions into the session", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ data: [{ b64_json: fakePng(640, 480) }] }), { status: 200 }),
    );
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "imgsteer-"));
    try {
      const session = await createSession({
        cwd: dir,
        config: { imageGen: { baseURL: "https://img.example/v1", apiKey: "k" } } as unknown as NonNullable<
          SessionOptions["config"]
        >,
      });
      type Reg = { toolRegistry: { get(n: string): typeof imageGenTool | undefined } };
      const tool = (session as unknown as Reg).toolRegistry.get("image_gen");
      expect(tool).toBeDefined();
      await tool!.execute({ prompt: "a cat" }, makeCtx(dir));
      const text = await waitForSteer(session);
      expect(text).toMatch(/Image job [0-9a-f]{8} finished: saved to `generated-images\/image-[^`]+\.png` \(640x480\)/);
      expect(text).toContain("read_image");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a failed job steers the error with a no-auto-retry instruction", async () => {
    vi.stubGlobal(
      "fetch",
      async () => new Response(JSON.stringify({ error: { message: "quota" } }), { status: 400 }),
    );
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "imgsteer-"));
    try {
      const session = await createSession({
        cwd: dir,
        config: { imageGen: { baseURL: "https://img.example/v1", apiKey: "k" } } as unknown as NonNullable<
          SessionOptions["config"]
        >,
      });
      type Reg = { toolRegistry: { get(n: string): typeof imageGenTool | undefined } };
      const tool = (session as unknown as Reg).toolRegistry.get("image_gen");
      await tool!.execute({ prompt: "a dog" }, makeCtx(dir));
      const text = await waitForSteer(session);
      expect(text).toMatch(/Image job [0-9a-f]{8} \(a dog\) failed:/);
      expect(text).toContain("do not retry on your own");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("jobs in other cwds do not steer this session", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ data: [{ b64_json: fakePng(10, 10) }] }), { status: 200 }),
    );
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "imgsteer-"));
    const other = mkdtempSync(join(realpathSync(tmpdir()), "imgother-"));
    try {
      const session = await createSession({
        cwd: dir,
        config: { imageGen: { baseURL: "https://img.example/v1", apiKey: "k" } } as unknown as NonNullable<
          SessionOptions["config"]
        >,
      });
      // Run the generation in a DIFFERENT cwd; wait for its completion there.
      const tool = { ...imageGenTool, config: { baseURL: "https://img.example/v1", apiKey: "k" } };
      const done = new Promise((res) => {
        const off = onImageJobCompletion(other, (m) => {
          off();
          res(m);
        });
      });
      await tool.execute({ prompt: "elsewhere" }, makeCtx(other));
      await done;
      const host = session as unknown as SteerHost;
      await new Promise((r) => setTimeout(r, 100));
      expect(host.steeringQueue?.filter((s) => s.text.includes("Image job")) ?? []).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });
});

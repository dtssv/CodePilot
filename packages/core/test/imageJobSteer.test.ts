// End-to-end completion integration: an image job finishing in a session's cwd
// lands a durable background-result notice and wakes the idle session without
// fabricating a user message. Covers both the done and failed shapes.

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "@codepilot/session/session.js";
import { imageGenTool } from "@codepilot/tools/imageGen.js";
import { onImageJobCompletion, recoverableImageJobCompletions } from "@codepilot/tools/imageJobs.js";
import { projectStatePath } from "@codepilot/platform/projectState.js";
import type { ToolContext } from "@codepilot/kernel/types.js";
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

type NoticeHost = {
  events: Array<{
    type: string;
    kind?: string;
    text?: string;
    role?: string;
    content?: Array<{ type: string; text?: string }>;
  }>;
};

function immediateProvider() {
  return {
    name: "mock",
    defaultModel: "mock",
    smallModel: "mock",
    maxRetries: 0,
    async *stream() {
      yield { kind: "text_delta", messageId: "m", text: "notified" };
      yield { kind: "done", finishReason: "stop" };
    },
  } as never;
}

async function waitForCompletionNotice(session: unknown, timeoutMs = 15_000): Promise<string> {
  const host = session as unknown as NoticeHost;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const hit = host.events?.find((e) => e.type === "system_notice" && e.kind === "background_job_completion" && e.text?.includes("Image job"));
    if (hit?.text) return hit.text;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("no durable image-job completion notice landed in the session");
}

async function waitForAssistantText(session: unknown, timeoutMs = 15_000): Promise<string> {
  const host = session as unknown as NoticeHost;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const hit = host.events?.find((e) => e.type === "message" && e.role === "assistant");
    const text = hit?.content?.map((block) => block.text ?? "").join("") ?? "";
    if (text) return text;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("completion wake did not produce an assistant response");
}

describe("image job completion steering", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a done job writes a durable notice and wakes the idle session", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data: [{ b64_json: fakePng(640, 480) }] }), { status: 200 }));
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "imgsteer-"));
    try {
      const session = await createSession({
        cwd: dir,
        config: {
          imageGen: { baseURL: "https://img.example/v1", apiKey: "k" },
        } as unknown as NonNullable<SessionOptions["config"]>,
        provider: immediateProvider(),
      });
      type Reg = {
        toolRegistry: { get(n: string): typeof imageGenTool | undefined };
      };
      const tool = (session as unknown as Reg).toolRegistry.get("image_gen");
      expect(tool).toBeDefined();
      await tool!.execute({ prompt: "a cat" }, { ...makeCtx(dir), sessionId: session.id });
      const text = await waitForCompletionNotice(session);
      expect(text).toMatch(/Image job [0-9a-f]{8} finished: saved to `generated-images\/image-[^`]+\.png` \(640x480\)/);
      expect(text).toContain("read_image");
      expect(text).toContain('<background-result kind="image"');
      expect(await waitForAssistantText(session)).toContain("notified");
      expect((session as unknown as NoticeHost).events.some((e) => e.type === "message" && e.role === "user")).toBe(false);
      await session.lifecycle.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("a failed job writes a durable notice and wakes the idle session", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ error: { message: "quota" } }), {
          status: 400,
        }),
    );
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "imgsteer-"));
    try {
      const session = await createSession({
        cwd: dir,
        config: {
          imageGen: { baseURL: "https://img.example/v1", apiKey: "k" },
        } as unknown as NonNullable<SessionOptions["config"]>,
        provider: immediateProvider(),
      });
      type Reg = {
        toolRegistry: { get(n: string): typeof imageGenTool | undefined };
      };
      const tool = (session as unknown as Reg).toolRegistry.get("image_gen");
      await tool!.execute({ prompt: "a dog" }, { ...makeCtx(dir), sessionId: session.id });
      const text = await waitForCompletionNotice(session);
      expect(text).toMatch(/Image job [0-9a-f]{8} \(a dog\) failed:/);
      expect(text).toContain("do not retry on your own");
      const host = session as unknown as NoticeHost;
      expect(await waitForAssistantText(session)).toContain("notified");
      expect(host.events.some((e) => e.type === "message" && e.role === "user")).toBe(false);
      await session.lifecycle.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("recovers a completion that fired while the owning session was disposed", async () => {
    let completeFetch!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      async () =>
        new Promise<Response>((resolve) => {
          completeFetch = resolve;
        }),
    );
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "imgsteer-"));
    let second: Awaited<ReturnType<typeof createSession>> | undefined;
    try {
      const first = await createSession({
        cwd: dir,
        config: {
          imageGen: { baseURL: "https://img.example/v1", apiKey: "k" },
        } as unknown as NonNullable<SessionOptions["config"]>,
        provider: immediateProvider(),
      });
      type Reg = {
        toolRegistry: { get(n: string): typeof imageGenTool | undefined };
      };
      const tool = (first as unknown as Reg).toolRegistry.get("image_gen");
      await tool!.execute({ prompt: "a cat" }, { ...makeCtx(dir), sessionId: first.id });
      await first.lifecycle.dispose();

      const completed = new Promise<void>((resolve) => {
        const off = onImageJobCompletion(dir, () => {
          off();
          resolve();
        });
      });
      completeFetch(new Response(JSON.stringify({ data: [{ b64_json: fakePng(320, 240) }] }), { status: 200 }));
      await completed;

      second = await createSession({
        cwd: dir,
        sessionId: first.id,
        config: {
          imageGen: { baseURL: "https://img.example/v1", apiKey: "k" },
        } as unknown as NonNullable<SessionOptions["config"]>,
        provider: immediateProvider(),
      });
      const text = await waitForCompletionNotice(second);
      expect(text).toMatch(/Image job [0-9a-f]{8} finished: saved to `generated-images\/image-[^`]+\.png` \(320x240\)/);
      expect(await waitForAssistantText(second)).toContain("notified");
      expect((second as unknown as NoticeHost).events.some((e) => e.type === "message" && e.role === "user")).toBe(false);
    } finally {
      await second?.lifecycle.dispose().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("treats a persisted running image job with no live process job as interrupted", async () => {
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "imgsteer-"));
    try {
      const jobsDir = projectStatePath(dir, "image-jobs");
      mkdirSync(jobsDir, { recursive: true });
      writeFileSync(
        join(jobsDir, "deadbeef.json"),
        JSON.stringify({
          id: "deadbeef",
          cwd: dir,
          kind: "image",
          ownerSessionId: "session_dead",
          promptExcerpt: "lost generation",
          outputRel: "generated-images/image-deadbeef",
          status: "running",
          startedAt: Date.now(),
        }),
      );
      const recovered = await recoverableImageJobCompletions(dir, "session_dead");
      expect(recovered).toHaveLength(1);
      expect(recovered[0]).toMatchObject({
        id: "deadbeef",
        status: "failed",
      });
      expect(recovered[0]?.error).toContain("stopped before this generation completed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("jobs in other cwds do not steer this session", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data: [{ b64_json: fakePng(10, 10) }] }), { status: 200 }));
    const dir = mkdtempSync(join(realpathSync(tmpdir()), "imgsteer-"));
    const other = mkdtempSync(join(realpathSync(tmpdir()), "imgother-"));
    try {
      const session = await createSession({
        cwd: dir,
        config: {
          imageGen: { baseURL: "https://img.example/v1", apiKey: "k" },
        } as unknown as NonNullable<SessionOptions["config"]>,
        provider: immediateProvider(),
      });
      // Run the generation in a DIFFERENT cwd; wait for its completion there.
      const tool = {
        ...imageGenTool,
        config: { baseURL: "https://img.example/v1", apiKey: "k" },
      };
      const done = new Promise((res) => {
        const off = onImageJobCompletion(other, (m) => {
          off();
          res(m);
        });
      });
      await tool.execute({ prompt: "elsewhere" }, makeCtx(other));
      await done;
      const host = session as unknown as NoticeHost;
      await new Promise((r) => setTimeout(r, 100));
      expect(host.events.filter((e) => e.type === "system_notice" && e.text?.includes("Image job"))).toHaveLength(0);
      await session.lifecycle.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });
});

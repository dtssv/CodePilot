import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession } from "../src/session/session.js";
import { imageGenTool } from "../src/tools/image_gen.js";
import type { SessionOptions } from "../src/types.js";

// M2 §4.4: image_gen config is per session (serve mode hosts many sessions in
// one process; the shared module object used to carry the newest one's key).

const tempHome = process.env.HOME ?? tmpdir();

describe("image_gen per-session config", () => {
  it("each session's image_gen carries its own endpoint and the module object is untouched", async () => {
    const before = imageGenTool.config;
    const dirA = mkdtempSync(join(tempHome, "img-a-"));
    const dirB = mkdtempSync(join(tempHome, "img-b-"));
    const cfg = (baseURL: string, apiKey: string) =>
      ({ imageGen: { baseURL, apiKey } }) as unknown as NonNullable<SessionOptions["config"]>;
    try {
      const a = await createSession({ cwd: dirA, config: cfg("https://img-a.example/v1", "key-a") });
      const b = await createSession({ cwd: dirB, config: cfg("https://img-b.example/v1", "key-b") });
      type Reg = { toolRegistry: { get(n: string): { config?: { baseURL?: string; apiKey?: string } } | undefined } };
      const tool = (s: unknown) => (s as Reg).toolRegistry.get("image_gen");
      expect(tool(a)).toBeDefined();
      expect(tool(b)).toBeDefined();
      expect(tool(a)).not.toBe(tool(b));
      expect(tool(a)!.config?.baseURL).toBe("https://img-a.example/v1");
      expect(tool(b)!.config?.baseURL).toBe("https://img-b.example/v1");
      expect(tool(a)!.config?.apiKey).toBe("key-a");
      expect(imageGenTool.config).toBe(before);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });
});

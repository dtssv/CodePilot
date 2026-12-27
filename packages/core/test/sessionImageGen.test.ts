import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSession, Session } from "@codepilot/session/session.js";
import { imageGenTool } from "@codepilot/tools/imageGen.js";
import type { SessionOptions } from "../src/types.js";
import { listAdvertisedToolNames } from "@codepilot/agentloop/toolSelection.js";
import { sessionPath } from "@codepilot/session/sessionUtils.js";
import { projectStateRoot } from "@codepilot/platform/projectState.js";
import { ScriptedChatProvider } from "./helpers/sessionTestkit.js";
import type { ToolRegistry } from "@codepilot/kernel/types.js";

// image_gen config is per session (serve mode hosts many sessions in one
// process; a shared module object would leak one session's key).

const tempHome = process.env.HOME ?? tmpdir();

describe("image_gen per-session config", () => {
  it("each session's image_gen carries its own endpoint and the module object is untouched", async () => {
    const before = imageGenTool.config;
    const dirA = mkdtempSync(join(tempHome, "img-a-"));
    const dirB = mkdtempSync(join(tempHome, "img-b-"));
    const cfg = (baseURL: string, apiKey: string) => ({ imageGen: { baseURL, apiKey } }) as unknown as NonNullable<SessionOptions["config"]>;
    try {
      const a = await createSession({
        cwd: dirA,
        config: cfg("https://img-a.example/v1", "key-a"),
      });
      const b = await createSession({
        cwd: dirB,
        config: cfg("https://img-b.example/v1", "key-b"),
      });
      type Reg = {
        toolRegistry: {
          get(n: string): { config?: { baseURL?: string; apiKey?: string } } | undefined;
        };
      };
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

describe("image_gen wire exposure", () => {
  async function inspectWire(mediaConfig: Record<string, unknown>) {
    const dir = mkdtempSync(join(tempHome, "img-wire-"));
    const id = `test_img_wire_${randomUUID()}`;
    const session = new Session(id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
        ...mediaConfig,
      } as never,
      model: "mock",
      provider: new ScriptedChatProvider([]),
      pluginRuntimes: false,
    });
    try {
      await session.lifecycle.init();
      type Reg = { toolRegistry: ToolRegistry };
      const registry = (session as unknown as Reg).toolRegistry;
      return {
        registry,
        advertised: listAdvertisedToolNames(registry, "agent", {
          deferredWire: true,
        }),
      };
    } finally {
      await session.lifecycle.dispose().catch(() => undefined);
      rmSync(projectStateRoot(dir), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
      rmSync(sessionPath(id), { force: true });
    }
  }

  it("configured endpoints register generation tools without direct-wire schemas; disabled endpoints do not register them", async () => {
    const enabled = await inspectWire({
      imageGen: { baseURL: "https://img.example/v1", apiKey: "key" },
      videoGen: { baseURL: "https://video.example/v1", apiKey: "key" },
    });
    expect(enabled.registry.get("image_gen")).toBeDefined();
    expect(enabled.registry.get("video_gen")).toBeDefined();
    expect(enabled.advertised).not.toContain("image_gen");
    expect(enabled.advertised).not.toContain("video_gen");
    expect(enabled.advertised).not.toContain("read_image");

    const disabled = await inspectWire({
      imageGen: { enabled: false },
      videoGen: { enabled: false },
    });
    expect(disabled.registry.get("image_gen")).toBeUndefined();
    expect(disabled.registry.get("video_gen")).toBeUndefined();
    expect(disabled.advertised).not.toContain("image_gen");
    expect(disabled.advertised).not.toContain("video_gen");
  });
});

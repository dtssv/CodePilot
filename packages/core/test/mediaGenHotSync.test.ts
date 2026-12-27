// Mid-session media-tool hot registration. These tests pin the sync
// semantics: registration follows endpoint resolution, removal and
// `enabled:false` unregister, key rotation re-registers, and the prompt
// admission path re-reads the file-backed config.

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { testUserHome } from "../../../scripts/test-user-home.mjs";

import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import { reloadMediaGenTools, syncMediaGenTools } from "@codepilot/session/sessionBuiltins.js";
import { sessionReload, type ReloadHost } from "@codepilot/session/sessionReload.js";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

function tmpCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-mediagen-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function hostWith(config: CodepilotConfig, cwd?: string) {
  const host: {
    config: CodepilotConfig;
    toolRegistry: ToolRegistry;
    cwd?: string;
    setConfig(value: CodepilotConfig): void;
  } = {
    config,
    toolRegistry: new ToolRegistry(),
    ...(cwd !== undefined ? { cwd } : {}),
    setConfig(value: CodepilotConfig) {
      host.config = value;
    },
  };
  return host;
}

const endpoint = {
  baseURL: "https://img.example.com/v1",
  apiKey: "test-key-1",
  model: "gpt-image-1",
};

function writeUserConfig(patch: Record<string, unknown>): void {
  const dir = join(testUserHome(), ".codepilot");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.json"), JSON.stringify(patch, null, 2));
}

describe("syncMediaGenTools", () => {
  it("registers image_gen when the endpoint is configured, with the session config copy", () => {
    const host = hostWith({ imageGen: { ...endpoint } });
    expect(syncMediaGenTools(host)).toBe(true);
    const tool = host.toolRegistry.get("image_gen") as { config?: unknown } | undefined;
    expect(tool).toBeDefined();
    expect((tool!.config as { apiKey?: string }).apiKey).toBe("test-key-1");
  });

  it("does not register when the endpoint is missing or disabled", () => {
    const host = hostWith({});
    expect(syncMediaGenTools(host)).toBe(false);
    expect(host.toolRegistry.get("image_gen")).toBeUndefined();

    const disabled = hostWith({ imageGen: { ...endpoint, enabled: false } });
    expect(syncMediaGenTools(disabled)).toBe(false);
    expect(disabled.toolRegistry.get("image_gen")).toBeUndefined();
  });

  it("unregisters when the endpoint is removed or disabled mid-session", () => {
    const host = hostWith({ imageGen: { ...endpoint } });
    syncMediaGenTools(host);
    expect(host.toolRegistry.get("image_gen")).toBeDefined();

    host.config = { ...host.config, imageGen: undefined };
    expect(syncMediaGenTools(host)).toBe(true);
    expect(host.toolRegistry.get("image_gen")).toBeUndefined();
  });

  it("is a no-op when nothing changed, and re-registers on key rotation", () => {
    const host = hostWith({ imageGen: { ...endpoint } });
    expect(syncMediaGenTools(host)).toBe(true);
    expect(syncMediaGenTools(host)).toBe(false);

    host.config = {
      ...host.config,
      imageGen: { ...endpoint, apiKey: "rotated-key" },
    };
    expect(syncMediaGenTools(host)).toBe(true);
    const tool = host.toolRegistry.get("image_gen") as {
      config?: { apiKey?: string };
    };
    expect(tool!.config!.apiKey).toBe("rotated-key");
  });

  it("tracks video_gen independently", () => {
    const host = hostWith({ videoGen: { ...endpoint } });
    expect(syncMediaGenTools(host)).toBe(true);
    expect(host.toolRegistry.get("video_gen")).toBeDefined();
    expect(host.toolRegistry.get("image_gen")).toBeUndefined();
  });
});

describe("reloadMediaGenTools (file-backed hot path)", () => {
  it("picks up a config.json write the session never saw", async () => {
    const cwd = tmpCwd();
    writeUserConfig({ provider: "openai", model: "x" });
    const host = hostWith({}, cwd);
    expect(host.toolRegistry.get("image_gen")).toBeUndefined();

    // The user configures the endpoint mid-session — the file write path is
    // what the settings RPC and direct edits share.
    writeUserConfig({
      provider: "openai",
      model: "x",
      imageGen: { ...endpoint },
    });
    expect(await reloadMediaGenTools(host)).toBe(true);
    expect(host.toolRegistry.get("image_gen")).toBeDefined();

    // …and removing it again unregisters on the next prompt.
    writeUserConfig({ provider: "openai", model: "x" });
    expect(await reloadMediaGenTools(host)).toBe(true);
    expect(host.toolRegistry.get("image_gen")).toBeUndefined();
  });

  it("does not clobber session-owned endpoint keys while copying media keys", async () => {
    const cwd = tmpCwd();
    writeUserConfig({
      provider: "openai",
      model: "file-model",
      imageGen: { ...endpoint },
    });
    const host = hostWith({ model: "session-model", apiKey: "session-key" } as never, cwd);
    await reloadMediaGenTools(host);
    expect((host.config as { model?: string }).model).toBe("session-model");
    expect((host.config as { apiKey?: string }).apiKey).toBe("session-key");
    expect(host.config.imageGen?.apiKey).toBe("test-key-1");
  });
});

describe("sessionReload media-tool sync", () => {
  function minimalHost(overrides: Partial<ReloadHost> = {}): ReloadHost {
    const host: Record<string, unknown> = {
      cwd: tmpCwd(),
      config: {} as never,
      discoveredSkills: [],
      customAgents: new Map(),
      skillToolHandle: null,
      pluginSkillDirs: [],
      pluginAgentDirs: [],
      turns: { isBusy: () => false },
      introspection: { getMcpManager: () => null },
      rebuildSystemPrompt: async () => undefined,
      mcp: null,
      mcpReady: Promise.resolve(null),
      ...overrides,
    };
    host.setConfig = (value: unknown) => {
      host.config = value;
    };
    host.setFileConfig = (value: unknown) => {
      host.fileConfig = value;
    };
    host.setDiscoveredSkills = (value: unknown) => {
      host.discoveredSkills = value;
    };
    host.setCustomAgents = (value: unknown) => {
      host.customAgents = value;
    };
    host.setMcp = (value: unknown) => {
      host.mcp = value;
    };
    host.setMcpReady = (value: unknown) => {
      host.mcpReady = value;
    };
    host.setRuntime = (value: unknown) => {
      host.runtime = value;
    };
    host.setRuntimeName = (value: unknown) => {
      host.runtimeName = value;
    };
    host.setEventSink = (value: unknown) => {
      host.eventSink = value;
    };
    host.setPluginSkillDirs = (value: unknown) => {
      host.pluginSkillDirs = value;
    };
    host.setPluginAgentDirs = (value: unknown) => {
      host.pluginAgentDirs = value;
    };
    host.setHooks = (value: unknown) => {
      host.hooks = value;
    };
    return host as unknown as ReloadHost;
  }

  it("reload registers image_gen when the fresh config brings an endpoint", async () => {
    writeUserConfig({
      provider: "openai",
      model: "x",
      imageGen: { ...endpoint },
    });
    const toolRegistry = new ToolRegistry();
    const host = minimalHost({ toolRegistry });
    await sessionReload(host);
    expect(toolRegistry.get("image_gen")).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// End-to-end: a real Session picks up the endpoint through the prompt path
// ---------------------------------------------------------------------------

describe("prompt-admission hot registration (end-to-end)", () => {
  it("a session without the endpoint gains image_gen on the next prompt after a config write", async () => {
    const { Session } = await import("@codepilot/session/session.js");
    const { ScriptedChatProvider, textTurn } = await import("./helpers/sessionTestkit.js");
    const dir = tmpCwd();
    writeUserConfig({ provider: "openai", model: "mock-model" });
    const provider = new ScriptedChatProvider([textTurn("one"), textTurn("two")]);
    const session = new Session(`test_mediagen_${Date.now()}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
      } as never,
      model: "mock-model",
      provider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    try {
      expect(session.introspection.getToolNames()).not.toContain("image_gen");
      await session.turns.prompt("first");
      await session.lifecycle.waitUntilIdle();
      expect(session.introspection.getToolNames()).not.toContain("image_gen");

      // The user configures the endpoint mid-session (settings RPC or direct
      // edit — both are the same file write). No restart, no /reload.
      writeUserConfig({
        provider: "openai",
        model: "mock-model",
        imageGen: {
          baseURL: "https://img.example.com/v1",
          apiKey: "e2e-key",
          model: "gpt-image-1",
        },
      });
      await session.turns.prompt("second");
      await session.lifecycle.waitUntilIdle();
      expect(session.introspection.getToolNames()).toContain("image_gen");

      // Removing the endpoint unregisters on the following prompt.
      writeUserConfig({ provider: "openai", model: "mock-model" });
      await session.turns.prompt("third");
      await session.lifecycle.waitUntilIdle();
      expect(session.introspection.getToolNames()).not.toContain("image_gen");
    } finally {
      await session.lifecycle.dispose().catch(() => undefined);
    }
  }, 30_000);
});

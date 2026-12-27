import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { Session } from "@codepilot/session/session.js";
import { ScriptedChatProvider } from "./helpers/sessionTestkit.js";

function baseConfig(browser?: unknown) {
  return {
    provider: "openai",
    model: "mock",
    apiKey: "x",
    permissionMode: "yolo",
    sandbox: { mode: "off" },
    autoCompact: false,
    autoMemoryEnabled: false,
    stopVerify: "off",
    ...(browser !== undefined ? { browser } : {}),
  } as never;
}

describe("browser session wiring", () => {
  let session: Session | undefined;

  afterEach(async () => {
    if (session) await session.lifecycle.dispose().catch(() => undefined);
    session = undefined;
  });

  test("browser tools are registered when the feature is enabled", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-browser-wiring-"));
    session = new Session(`bw-on-${Date.now()}`, {
      cwd: dir,
      config: baseConfig({ enabled: true, headless: true }),
      model: "mock",
      provider: new ScriptedChatProvider([]),
      pluginRuntimes: false,
    } as never);
    await session.lifecycle.init();
    const registry = (session as unknown as { toolRegistry: { get(n: string): unknown } }).toolRegistry;
    expect(registry.get("browser_open")).toBeTruthy();
    expect(registry.get("browser_snapshot")).toBeTruthy();
    expect(registry.get("browser_click")).toBeTruthy();
    expect(registry.get("browser_evaluate")).toBeTruthy();
  });

  test("browser tools are absent when the feature is disabled or unconfigured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-browser-wiring-"));
    session = new Session(`bw-off-${Date.now()}`, {
      cwd: dir,
      config: baseConfig(),
      model: "mock",
      provider: new ScriptedChatProvider([]),
      pluginRuntimes: false,
    } as never);
    await session.lifecycle.init();
    const registry = (session as unknown as { toolRegistry: { get(n: string): unknown } }).toolRegistry;
    expect(registry.get("browser_open")).toBeUndefined();
    expect(registry.get("browser_snapshot")).toBeUndefined();
  });

  test("browser tools are absent when enabled is explicitly false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-browser-wiring-"));
    session = new Session(`bw-false-${Date.now()}`, {
      cwd: dir,
      config: baseConfig({ enabled: false }),
      model: "mock",
      provider: new ScriptedChatProvider([]),
      pluginRuntimes: false,
    } as never);
    await session.lifecycle.init();
    const registry = (session as unknown as { toolRegistry: { get(n: string): unknown } }).toolRegistry;
    expect(registry.get("browser_open")).toBeUndefined();
  });
});

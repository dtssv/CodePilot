import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { formatSessionHeaderLine } from "@codepilot/session-store/format.js";
import { Session } from "@codepilot/session/session.js";
import { SESSIONS_DIR, sessionPath } from "../src/sessionUtils.js";
import { ScriptedChatProvider, textTurn } from "./helpers/sessionTestkit.js";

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

  test("browser tools stay unregistered until /browser explicitly invokes control", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-browser-wiring-"));
    session = new Session(`bw-on-${Date.now()}`, {
      cwd: dir,
      config: baseConfig({ enabled: true, headless: true }),
      model: "mock",
      provider: new ScriptedChatProvider([textTurn("ok")]),
      pluginRuntimes: false,
    } as never);
    await session.lifecycle.init();
    const registry = (session as unknown as { toolRegistry: { get(n: string): unknown } }).toolRegistry;
    expect(registry.get("browser_open")).toBeUndefined();
    expect(registry.get("browser_snapshot")).toBeUndefined();
    expect(registry.get("browser_click")).toBeUndefined();
    expect(registry.get("browser_evaluate")).toBeUndefined();

    // A normal prompt still must not register browser tools.
    await session.turns.prompt("hello");
    await session.lifecycle.waitUntilIdle();
    expect(registry.get("browser_open")).toBeUndefined();

    // `/browser <task>` activates browser control + registers browser_* tools.
    await session.turns.prompt("Please inspect the page.", undefined, undefined, { displayAs: "/browser inspect the page" });
    await session.lifecycle.waitUntilIdle();
    expect(registry.get("browser_open")).toBeTruthy();
    expect(registry.get("browser_snapshot")).toBeTruthy();
    expect(registry.get("browser_click")).toBeTruthy();
    expect(registry.get("browser_evaluate")).toBeTruthy();
  });

  test("a direct /browser verb initializes the manager and registers model tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-browser-wiring-"));
    session = new Session(`bw-direct-${Date.now()}`, {
      cwd: dir,
      config: baseConfig({ enabled: true, headless: true }),
      model: "mock",
      provider: new ScriptedChatProvider([]),
      pluginRuntimes: false,
    } as never);
    await session.lifecycle.init();
    const registry = (session as unknown as { toolRegistry: { get(n: string): unknown } }).toolRegistry;
    expect(registry.get("browser_open")).toBeUndefined();
    await session.turns.runBrowserDirect("tabs");
    await session.lifecycle.waitUntilIdle();
    expect(registry.get("browser_open")).toBeTruthy();
    expect(registry.get("browser_snapshot")).toBeTruthy();
  });

  test("resuming a transcript with a /browser turn restores browser tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-browser-wiring-"));
    const id = `bw-resume-${Date.now()}`;
    const file = sessionPath(id);
    mkdirSync(SESSIONS_DIR, { recursive: true });
    writeFileSync(
      file,
      `${[
        formatSessionHeaderLine(),
        JSON.stringify({
          type: "message",
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "Please inspect the page." }],
          displayAs: "/browser inspect the page",
        }),
      ].join("\n")}\n`,
      "utf-8",
    );
    try {
      session = new Session(id, {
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
    } finally {
      await session?.lifecycle.dispose().catch(() => undefined);
      session = undefined;
      rmSync(file, { force: true });
    }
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
    await session.turns.prompt("task", undefined, undefined, { displayAs: "/browser task" });
    await session.lifecycle.waitUntilIdle();
    expect(registry.get("browser_open")).toBeUndefined();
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

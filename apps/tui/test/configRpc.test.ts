import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWebSocketServer, type WebSocketServerHandle } from "@codepilot/protocol/ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configRpcFromWire, setTuiConfigRpc, tuiConfigRpc } from "../src/configRpc.js";
import { engineRpcFromWire, setTuiEngineRpc, tuiEngineRpc } from "../src/engineRpc.js";
import { startLocalProtocol } from "../src/localProtocol.js";
import { RemoteSession } from "../src/remoteSession.js";

const noopBridges = {
  onPermissionRequest: async () => "deny" as const,
  onAskUser: async () => ({}) as never,
};

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

function readConfig(): { providers?: Record<string, { apiKey?: string }>; onboardedAt?: string } {
  const home = process.env.HOME!;
  return JSON.parse(readFileSync(join(home, ".codepilot", "config.json"), "utf8"));
}

async function exerciseClient(opts: { cwd: string; connect: () => Promise<RemoteSession> }): Promise<void> {
  const remote = await opts.connect();
  try {
    setTuiConfigRpc(configRpcFromWire(remote.configWire(), opts.cwd));
    setTuiEngineRpc(engineRpcFromWire(remote.configWire(), opts.cwd));

    // Config write + load.
    const stamp = "2026-12-26T00:00:00.000Z";
    await tuiConfigRpc().setOnboarded(stamp);
    expect(readConfig().onboardedAt).toBe(stamp);

    // Provider persistence, config load, model listing and resolution.
    await tuiConfigRpc().upsertProvider(
      "testprov",
      {
        provider: "openai",
        displayName: "Test Provider",
        baseURL: "https://example.test/v1",
        apiKey: "sk-test",
        model: "alpha",
        models: ["alpha", "beta"],
      },
      { setActive: true },
    );
    const cfg = await tuiConfigRpc().config();
    expect(cfg.providers.testprov).toMatchObject({ provider: "openai", model: "alpha", hasApiKey: true });
    expect(cfg.templates.length).toBeGreaterThan(0);
    expect((await tuiConfigRpc().searchEngines()).length).toBeGreaterThan(0);
    const models = await tuiConfigRpc().selectableModels();
    expect(models.some((m) => m.providerId === "testprov" && m.model === "beta")).toBe(true);
    expect(await tuiConfigRpc().resolveModelTarget("testprov/beta")).toEqual({ model: "beta", providerId: "testprov" });
    expect(await tuiConfigRpc().resolveModelTarget("beta")).toEqual({ model: "beta", providerId: "testprov" });

    // Device-flow login persists the credential server-side; logout removes it.
    await tuiConfigRpc().deviceAuthStart("kimi");
    let kimi = await tuiConfigRpc().deviceAuthStatus("kimi");
    for (let i = 0; i < 200 && kimi.state === "pending"; i++) {
      await new Promise((r) => setTimeout(r, 25));
      kimi = await tuiConfigRpc().deviceAuthStatus("kimi");
    }
    expect(kimi.state).toBe("authorized");
    expect(readConfig().providers?.kimi?.apiKey).toBeTruthy();
    expect(existsSync(join(process.env.HOME!, ".codepilot", "kimi-oauth.json"))).toBe(true);
    expect((await tuiConfigRpc().providerLogout("kimi")).removed).toBe(true);
    expect(readConfig().providers?.kimi?.apiKey).toBeUndefined();

    // Engine capabilities.
    expect(await tuiEngineRpc().resolveMcpToolExposure("codemode", { read: "direct" }, "read")).toBe("direct");
    expect(await tuiEngineRpc().resolveMcpToolExposure("hidden", undefined, "other")).toBe("hidden");
    expect(await tuiEngineRpc().resolveMcpToolExposure("codemode", undefined, "other")).toBe("codemode");

    const added = await remote.configWire().scheduleAdd({
      title: "Ping",
      prompt: "ping",
      cwd: opts.cwd,
      kind: "once",
      runAt: Date.now() + 60_000,
    });
    const tasks = await tuiEngineRpc().listScheduledTasks();
    expect(tasks.some((t) => t.id === added.task.id)).toBe(true);

    const gc = await tuiEngineRpc().gcProjectArtifacts(remote.id, true);
    expect(typeof gc.removed).toBe("number");
    expect(typeof gc.bytesReclaimed).toBe("number");
    expect(typeof gc.scanned).toBe("number");
    expect(typeof gc.referenced).toBe("number");

    const hooks = await tuiEngineRpc().describeHooks(remote.id);
    expect(hooks.length).toBeGreaterThan(0);
    const skills = await tuiEngineRpc().describeSkills(opts.cwd, remote.id);
    expect(skills.length).toBeGreaterThan(0);
    const listed = await tuiEngineRpc().listPromptCommands(opts.cwd);
    expect(Array.isArray(listed.commands)).toBe(true);
  } finally {
    setTuiConfigRpc(undefined);
    setTuiEngineRpc(undefined);
    await remote.lifecycle.dispose();
  }
}

describe("TUI config writes and engine reads go through protocol RPC", () => {
  let close: (() => Promise<void>) | undefined;
  let server: WebSocketServerHandle | undefined;
  let cwd: string;

  afterEach(async () => {
    vi.unstubAllGlobals();
    setTuiConfigRpc(undefined);
    setTuiEngineRpc(undefined);
    await close?.();
    close = undefined;
    await server?.close().catch(() => {});
    server = undefined;
    if (cwd) rmSync(cwd, { recursive: true, force: true });
  });

  function stubKimiDeviceFlow(): void {
    const realFetch = globalThis.fetch.bind(globalThis);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("device_authorization")) {
          return jsonResponse({
            device_code: "dev-code",
            user_code: "KIMI-1",
            verification_uri: "https://kimi.example/device",
            verification_uri_complete: "https://kimi.example/device?code=KIMI-1",
            interval: 0.02,
            expires_in: 900,
          });
        }
        if (url.includes("/api/oauth/token")) {
          return jsonResponse({ access_token: "kimi-access", refresh_token: "kimi-refresh", expires_in: 3600 });
        }
        return await realFetch(input, init);
      }),
    );
  }

  it("in-process protocol persists config/credentials and serves engine capabilities", async () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-tui-cfg-"));
    stubKimiDeviceFlow();
    const local = await startLocalProtocol({ cwd, permissionMode: "ask" });
    close = local.close;
    await exerciseClient({
      cwd,
      connect: () =>
        RemoteSession.connect({
          url: "loopback://local",
          cwd,
          permissionMode: "ask",
          openTransport: local.openClient,
          ...noopBridges,
        }),
    });
  }, 45_000);

  it("remote websocket protocol persists config/credentials and serves engine capabilities", async () => {
    cwd = mkdtempSync(join(tmpdir(), "cp-tui-cfg-"));
    stubKimiDeviceFlow();
    server = await startWebSocketServer({
      port: 0,
      auth: "none",
      defaultCwd: cwd,
      allowedOrigins: ["*"],
      heartbeatMs: 0,
    } as never);
    await exerciseClient({
      cwd,
      connect: () =>
        RemoteSession.connect({
          url: server!.url,
          cwd,
          permissionMode: "ask",
          ...noopBridges,
        }),
    });
  }, 45_000);
});

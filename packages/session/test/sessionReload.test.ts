import { describe, expect, it } from "vitest";
import type { McpManager } from "@codepilot/mcp/mcp.js";
import { reconcileMcpServers, sessionReload, type ReloadHost } from "../src/sessionReload.js";

/** Minimal fake manager recording the reconcile calls in order. */
function fakeManager(live: Record<string, Record<string, unknown>>) {
  const configs = new Map(Object.entries(live));
  const calls: Array<[string, unknown]> = [];
  const manager = {
    liveServerNames: () => [...configs.keys()],
    getServerConfig: (name: string) => configs.get(name) as never,
    setServerConfig: async (name: string, entry: unknown) => {
      calls.push([name, entry]);
      if (entry === null) configs.delete(name);
      else configs.set(name, entry as Record<string, unknown>);
    },
  } as unknown as McpManager;
  return { manager, calls, configs };
}

describe("reconcileMcpServers", () => {
  it("leaves unchanged servers untouched", async () => {
    const { manager, calls } = fakeManager({
      a: { type: "stdio", command: "x" },
    });
    const r = await reconcileMcpServers(manager, {
      a: { type: "stdio", command: "x" },
    });
    expect(calls).toEqual([]);
    expect(r).toEqual({ started: [], stopped: [], restarted: [] });
  });

  it("treats key-order-only differences as unchanged", async () => {
    const { manager, calls } = fakeManager({
      a: { type: "stdio", command: "x", args: ["1"] },
    });
    await reconcileMcpServers(manager, {
      a: { args: ["1"], command: "x", type: "stdio" },
    });
    expect(calls).toEqual([]);
  });

  it("starts added servers", async () => {
    const { manager, calls } = fakeManager({});
    const r = await reconcileMcpServers(manager, {
      b: { type: "stdio", command: "y" },
    });
    expect(r.started).toEqual(["b"]);
    expect(calls).toEqual([["b", { type: "stdio", command: "y" }]]);
  });

  it("stops servers removed from the file-backed config", async () => {
    const { manager } = fakeManager({ gone: { type: "stdio", command: "x" } });
    const r = await reconcileMcpServers(manager, {});
    expect(r.stopped).toEqual(["gone"]);
  });

  it("restarts servers whose entries changed", async () => {
    const { manager } = fakeManager({ a: { type: "stdio", command: "x" } });
    const r = await reconcileMcpServers(manager, {
      a: { type: "stdio", command: "x2" },
    });
    expect(r.restarted).toEqual(["a"]);
  });

  it("stops entries freshly marked disabled without restart", async () => {
    const { manager, calls } = fakeManager({
      a: { type: "stdio", command: "x" },
    });
    const r = await reconcileMcpServers(manager, {
      a: { type: "stdio", command: "x", disabled: true },
    });
    expect(r.stopped).toEqual(["a"]);
    expect(r.restarted).toEqual([]);
    expect(calls).toEqual([["a", null]]);
  });

  it("ignores disabled entries that were never live", async () => {
    const { manager, calls } = fakeManager({});
    await reconcileMcpServers(manager, {
      a: { type: "stdio", command: "x", disabled: true },
    });
    expect(calls).toEqual([]);
  });

  it("mixed diff applies every action class in one pass", async () => {
    const { manager } = fakeManager({
      keep: { type: "stdio", command: "k" },
      change: { type: "stdio", command: "c1" },
      drop: { type: "stdio", command: "d" },
    });
    const r = await reconcileMcpServers(manager, {
      keep: { type: "stdio", command: "k" },
      change: { type: "stdio", command: "c2" },
      add: { type: "stdio", command: "a" },
    });
    expect(r.started).toEqual(["add"]);
    expect(r.stopped).toEqual(["drop"]);
    expect(r.restarted).toEqual(["change"]);
  });
});

describe("sessionReload", () => {
  function minimalHost(overrides: Partial<ReloadHost> = {}): ReloadHost {
    const host: Record<string, unknown> = {
      cwd: "/tmp",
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

  it("refuses while a turn is busy", async () => {
    await expect(sessionReload(minimalHost({ turns: { isBusy: () => true } }))).rejects.toThrow(/wait for the current turn/);
  });

  it("returns a zero-MCP report when no servers are configured anywhere", async () => {
    const host = minimalHost();
    const report = await sessionReload(host);
    expect(report.mcpStarted).toEqual([]);
    expect(report.mcpStopped).toEqual([]);
    expect(report.mcpRestarted).toEqual([]);
    expect(typeof report.skills).toBe("number");
  });

  it("rebuilds the system prompt even when nothing changed", async () => {
    let rebuilt = 0;
    await sessionReload(
      minimalHost({
        rebuildSystemPrompt: async () => {
          rebuilt += 1;
        },
      }),
    );
    expect(rebuilt).toBe(1);
  });
});

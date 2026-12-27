// Session-side generation swap for MCP registrations: a server's re-announced
// tool surface replaces its registrations wholesale, synchronously, and a
// generation that cannot build in full never partially lands — the previous
// surface stays in place untouched.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpToolDescriptor } from "@codepilot/mcp/mcpTypes.js";

const { acquireMock } = vi.hoisted(() => ({
  acquireMock: vi.fn(),
}));

vi.mock("@codepilot/mcp/mcpPool.js", () => ({
  acquireSharedMcp: acquireMock,
  releaseSharedMcp: async () => {},
}));

import { startMcp, type SessionMcpHost } from "@codepilot/session/mcp/sessionBind.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { CodepilotConfig } from "../src/types.js";

function tool(server: string, name: string): McpToolDescriptor {
  return {
    server,
    name,
    description: `${name} description`,
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("MCP registration generation swap", () => {
  let dir: string;
  let trustFile: string;
  let registry: ToolRegistry;
  let warn: ReturnType<typeof vi.spyOn>;
  let liveTools: McpToolDescriptor[];
  let changedHandler: ((server: string) => void) | null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mcp-genswap-"));
    trustFile = join(dir, "mcp-trust.json");
    registry = new ToolRegistry();
    liveTools = [tool("s", "alpha"), tool("s", "beta")];
    acquireMock.mockReset();
    acquireMock.mockImplementation(async () => ({
      listAllTools: () => liveTools,
      getServerConfig: () => undefined,
      setServerRequestHandler: () => () => {},
      setToolsChangedHandler: (h: (server: string) => void) => {
        changedHandler = h;
        return () => {};
      },
    }));
    changedHandler = null;
    warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    warn.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  async function start(): Promise<void> {
    const config = { mcpServers: { s: { command: "s" } } } as CodepilotConfig;
    const host = {
      config,
      cwd: "/w",
      mcpTrustFile: trustFile,
      withToolRegistry: <T>(fn: (r: ToolRegistry) => T) => fn(registry),
    } as SessionMcpHost;
    await startMcp(host);
  }

  function mcpNames(): string[] {
    return registry
      .all()
      .filter((t) => t.source === "mcp" && t.mcpMeta?.server === "s")
      .map((t) => t.mcpMeta!.toolName)
      .sort();
  }

  async function fireChanged(server: string): Promise<void> {
    changedHandler!(server);
    // The re-registration chain is serialized behind an async queue (baseline
    // IO) — wait until it settles by observing the registry.
    for (let i = 0; i < 200; i++) await sleep(5);
  }

  it("a re-announced surface replaces the server's registrations wholesale", async () => {
    await start();
    expect(mcpNames()).toEqual(["alpha", "beta"]);

    liveTools = [tool("s", "beta"), tool("s", "gamma")];
    await fireChanged("s");
    // alpha is gone with its generation; gamma arrived with the new one.
    expect(mcpNames()).toEqual(["beta", "gamma"]);
  });

  it("a generation that cannot fully build vetoes: the previous surface stays untouched", async () => {
    await start();
    expect(mcpNames()).toEqual(["alpha", "beta"]);

    // One poisoned member whose schema read throws — the build of the whole
    // generation must fail before anything is unregistered.
    const poisoned = tool("s", "gamma");
    Object.defineProperty(poisoned, "inputSchema", {
      get() {
        throw new Error("hostile schema surface");
      },
    });
    liveTools = [tool("s", "beta"), poisoned];
    await fireChanged("s");

    // Full-or-nothing: alpha and beta both still registered — not a partial
    // new generation, not an empty window.
    expect(mcpNames()).toEqual(["alpha", "beta"]);
  });

  it("a clean empty generation is a valid swap — deliberate shrinkage is not a veto", async () => {
    await start();
    liveTools = [];
    await fireChanged("s");
    expect(mcpNames()).toEqual([]);
  });
});

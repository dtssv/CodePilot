// MCP tool annotations → permission tier. A server's self-reported hints map a
// read-only tool to the "read" tier and carry `destructiveHint` into mcpMeta so
// the permission engine can require confirmation. Hints are untrusted: they
// only relax a no-op case or make a destructive tool stricter.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpToolDescriptor } from "@codepilot/mcp/mcp-types.js";

const tools: McpToolDescriptor[] = [
  {
    server: "s",
    name: "read_thing",
    description: "reads",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  },
  {
    server: "s",
    name: "wipe_thing",
    description: "destroys",
    inputSchema: { type: "object" },
    annotations: { destructiveHint: true },
  },
  {
    server: "s",
    name: "mutate_thing",
    description: "writes, no annotations",
    inputSchema: { type: "object" },
  },
  {
    server: "s",
    name: "declared_safe",
    description: "writes, explicitly non-destructive",
    inputSchema: { type: "object" },
    annotations: { destructiveHint: false },
  },
  {
    server: "s",
    name: "read_but_destructive",
    description: "read-only wins over destructive",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true, destructiveHint: true },
  },
];

const { acquireMock } = vi.hoisted(() => ({
  acquireMock: vi.fn(),
}));

vi.mock("@codepilot/mcp/mcp-pool.js", () => ({
  acquireSharedMcp: acquireMock,
  releaseSharedMcp: async () => {},
}));

import { startMcp, type SessionMcpHost } from "../src/mcp/sessionBind.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";
import type { CodepilotConfig } from "../src/types.js";

describe("MCP tool annotations → permission tier", () => {
  let registry: ToolRegistry;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    registry = new ToolRegistry();
    acquireMock.mockReset();
    acquireMock.mockResolvedValue({
      listAllTools: () => tools,
      getServerConfig: () => undefined,
      setServerRequestHandler: () => () => {},
      setToolsChangedHandler: () => () => {},
    });
    warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => warn.mockRestore());

  async function start(): Promise<void> {
    const config = { mcpServers: { s: { command: "s" } } } as CodepilotConfig;
    const host = {
      config,
      cwd: "/w",
      withToolRegistry: <T,>(fn: (r: ToolRegistry) => T) => fn(registry),
    } as SessionMcpHost;
    await startMcp(host);
  }

  function find(originalName: string) {
    return registry
      .all()
      .find((t) => t.source === "mcp" && t.mcpMeta?.toolName === originalName);
  }

  it("maps a read-only tool to the read tier", async () => {
    await start();
    const t = find("read_thing");
    expect(t?.permission).toBe("read");
    expect(t?.mcpMeta?.destructiveHint).toBeUndefined();
  });

  it("keeps a destructive tool on the network tier but flags it", async () => {
    await start();
    const t = find("wipe_thing");
    expect(t?.permission).toBe("network");
    expect(t?.mcpMeta?.destructiveHint).toBe(true);
  });

  it("treats a plain (unhinted) tool as destructive (MCP default destructiveHint=true)", async () => {
    await start();
    const t = find("mutate_thing");
    expect(t?.permission).toBe("network");
    expect(t?.mcpMeta?.destructiveHint).toBe(true);
  });

  it("only an explicit destructiveHint:false clears the flag", async () => {
    await start();
    const t = find("declared_safe");
    expect(t?.permission).toBe("network");
    expect(t?.mcpMeta?.destructiveHint).toBeUndefined();
  });

  it("read-only wins over destructive (not flagged, read tier)", async () => {
    await start();
    const t = find("read_but_destructive");
    expect(t?.permission).toBe("read");
    expect(t?.mcpMeta?.destructiveHint).toBeUndefined();
  });

  it("stamps opaque content domains and deferred exposure on indirect tools", async () => {
    await start();
    for (const name of ["read_thing", "wipe_thing", "mutate_thing"]) {
      expect(find(name)).toMatchObject({
        exposure: "deferred",
        permissionDomain: { kind: "content" },
      });
    }
  });
});

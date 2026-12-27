// mcp/tool-exposure-live roundtrip: write-back plus live reconcile through
// the RPC surface; parameter validation rejects malformed requests.

import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleMcpToolExposureLive } from "../src/server/handlers/mcp.js";
import { liveSessions } from "../src/server/liveSessions.js";
import type { ServerContext } from "../src/server/context.js";

describe("mcp/tool-exposure-live RPC", () => {
  const ctx = {
    initialized: true,
    sessions: new Map(),
  } as unknown as ServerContext;

  afterEach(() => {
    liveSessions.delete("stub-live");
    vi.restoreAllMocks();
  });

  function stubSession(cwd: string) {
    const setServerConfig = vi.fn().mockResolvedValue(undefined);
    return {
      session: {
        id: "stub",
        getCwd: () => cwd,
        introspection: {
          getMcpManager: () => ({ setServerConfig }),
        },
        meta: {
          getConfig: () => ({ mcpServers: { srv: { command: "x" } } }),
        },
      } as never,
      setServerConfig,
    };
  }

  it("writes the override to the defining file and reconciles the manager", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-tool-rpc-"));
    writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { srv: { command: "x" } } }));
    const { session, setServerConfig } = stubSession(dir);
    liveSessions.set("stub-live", {
      session,
      holders: new Set(),
      prompts: new Map(),
    } as never);
    const res = await handleMcpToolExposureLive(ctx, {
      sessionId: "stub-live",
      name: "srv",
      tool: "get_issue",
      exposure: "direct",
    });
    expect(res.ok).toBe(true);
    const doc = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf-8"));
    expect(doc.mcpServers.srv.toolExposure).toEqual({ get_issue: "direct" });
    expect(setServerConfig).toHaveBeenCalledOnce();
    const entry = setServerConfig.mock.calls[0]![1] as {
      toolExposure?: Record<string, string>;
    };
    expect(entry.toolExposure).toEqual({ get_issue: "direct" });
  });

  it("undefined exposure drops the key in config and reconcile payload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-tool-rpc-"));
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          srv: { command: "x", toolExposure: { get_issue: "direct" } },
        },
      }),
    );
    const { session, setServerConfig } = stubSession(dir);
    liveSessions.set("stub-live", {
      session,
      holders: new Set(),
      prompts: new Map(),
    } as never);
    await handleMcpToolExposureLive(ctx, {
      sessionId: "stub-live",
      name: "srv",
      tool: "get_issue",
    });
    const doc = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf-8"));
    expect(doc.mcpServers.srv.toolExposure).toBeUndefined();
    const entry = setServerConfig.mock.calls[0]![1] as Record<string, unknown>;
    expect("toolExposure" in entry).toBe(false);
  });

  it("rejects malformed params and unknown sessions", async () => {
    await expect(handleMcpToolExposureLive(ctx, { sessionId: "x", name: "", tool: "t" })).rejects.toThrow(/name required/);
    await expect(handleMcpToolExposureLive(ctx, { sessionId: "x", name: "s" })).rejects.toThrow(/tool required/);
    await expect(
      handleMcpToolExposureLive(ctx, {
        sessionId: "x",
        name: "s",
        tool: "t",
        exposure: "bogus",
      }),
    ).rejects.toThrow(/exposure must be one of/);
    await expect(
      handleMcpToolExposureLive(ctx, {
        sessionId: "nope",
        name: "s",
        tool: "t",
      }),
    ).rejects.toThrow(/session not found/);
  });
});

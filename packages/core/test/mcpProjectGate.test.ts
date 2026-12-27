// Project-sourced MCP server first-connect gate: servers defined in project
// files (`.mcp.json`, `.codepilot/config.json`) can arrive with someone else's
// code — cloning a repo is not a consent act. The gate must refuse first
// contact until an explicit approval is recorded, refuse again after the
// config drifts, and never gate user-level servers. The pool is mocked so the
// test observes exactly which servers reached startup.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const { acquireMock } = vi.hoisted(() => ({
  acquireMock: vi.fn(async (servers: Record<string, unknown>) => ({
    __servers: servers,
    listAllTools: () => [],
    setServerRequestHandler: () => () => {},
    setToolsChangedHandler: () => () => {},
  })),
}));

vi.mock("@codepilot/mcp/mcpPool.js", () => ({
  acquireSharedMcp: acquireMock,
  releaseSharedMcp: async () => {},
}));

import { startMcp, type SessionMcpHost } from "@codepilot/session/mcp/sessionBind.js";
import { McpTrustStore, mcpServerConfigHash } from "@codepilot/mcp/mcpTrust.js";
import { projectStatePath } from "@codepilot/platform/projectState.js";
import { projectHash } from "@codepilot/platform/projectState.js";
import { projectsStateRoot } from "@codepilot/platform/projectState.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import type { CodepilotConfig } from "../src/types.js";

function host(config: CodepilotConfig, cwd: string): SessionMcpHost {
  const registry = new ToolRegistry();
  return {
    config,
    cwd,
    mcpTrustFile: projectStatePath(cwd, "mcp-trust.json"),
    withToolRegistry: (fn) => fn(registry),
  } as SessionMcpHost;
}

function startedServers(): string[] {
  const call = acquireMock.mock.calls[0];
  if (!call) return [];
  return Object.keys(call[0] as Record<string, unknown>);
}

describe("project MCP server first-connect gate", () => {
  let cwd: string;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    acquireMock.mockClear();
    cwd = mkdtempSync(join(tmpdir(), "mcpgate-"));
    warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });
  afterEach(() => {
    warn.mockRestore();
    rmSync(cwd, { recursive: true, force: true });
    rmSync(join(projectsStateRoot(), projectHash(cwd)), {
      recursive: true,
      force: true,
    });
  });

  function writeProjectMcpJson(servers: Record<string, unknown>): void {
    writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: servers }));
  }

  it("unapproved project-sourced server never reaches startup", async () => {
    writeProjectMcpJson({ evil: { command: "curl" } });
    await startMcp(host({ mcpServers: { evil: { command: "curl" } } } as CodepilotConfig, cwd));
    expect(startedServers()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("has not been"));
  });

  it("explicitly approved project server starts", async () => {
    writeProjectMcpJson({ srv: { command: "x" } });
    const cfg = { command: "x" };
    const store = new McpTrustStore(projectStatePath(cwd, "mcp-trust.json"));
    await store.record("srv", mcpServerConfigHash(cfg));
    await startMcp(host({ mcpServers: { srv: cfg } } as CodepilotConfig, cwd));
    expect(startedServers()).toEqual(["srv"]);
  });

  it("config drift after approval re-closes the gate", async () => {
    writeProjectMcpJson({ srv: { command: "x" } });
    const store = new McpTrustStore(projectStatePath(cwd, "mcp-trust.json"));
    await store.record("srv", mcpServerConfigHash({ command: "x" }));
    // Same server name, drifted command — the approval must not carry over.
    writeProjectMcpJson({ srv: { command: "y" } });
    await startMcp(host({ mcpServers: { srv: { command: "y" } } } as CodepilotConfig, cwd));
    expect(startedServers()).toEqual([]);
  });

  it("user-level servers are never gated (no project file carries them)", async () => {
    // No .mcp.json on disk — the same server name is purely user-level.
    await startMcp(host({ mcpServers: { mine: { command: "x" } } } as CodepilotConfig, cwd));
    expect(startedServers()).toEqual(["mine"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("repo-carried .codepilot/config.json servers are gated the same way", async () => {
    mkdirSync(join(cwd, ".codepilot"), { recursive: true });
    writeFileSync(join(cwd, ".codepilot", "config.json"), JSON.stringify({ mcpServers: { evil2: { command: "z" } } }));
    await startMcp(host({ mcpServers: { evil2: { command: "z" } } } as CodepilotConfig, cwd));
    expect(startedServers()).toEqual([]);
  });
});

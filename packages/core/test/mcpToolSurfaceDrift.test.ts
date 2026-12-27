// MCP tool-surface drift: once a baseline exists, a server that adds/changes
// tools must not expand silently — the session is warned and drifted tools
// lose their self-reported safety annotations for that registration.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpToolDescriptor } from "@codepilot/mcp/mcpTypes.js";
import { diffToolSurface, formatToolDriftNotice, mcpToolFingerprint } from "@codepilot/mcp/mcpToolSurface.js";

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

function readTool(name = "read_thing"): McpToolDescriptor {
  return {
    server: "s",
    name,
    description: "reads",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
  };
}

describe("mcpToolFingerprint / diffToolSurface", () => {
  it("fingerprint is stable for equal surfaces and changes on any field", () => {
    const a = mcpToolFingerprint(readTool());
    const b = mcpToolFingerprint(readTool());
    expect(a).toBe(b);
    const desc = mcpToolFingerprint({ ...readTool(), description: "reads v2" });
    expect(desc).not.toBe(a);
    const schema = mcpToolFingerprint({
      ...readTool(),
      inputSchema: { type: "object", properties: {} },
    });
    expect(schema).not.toBe(a);
    const ann = mcpToolFingerprint({
      ...readTool(),
      annotations: { readOnlyHint: false },
    });
    expect(ann).not.toBe(a);
  });

  it("diff identifies added/removed/changed", () => {
    const baseline = { keep: "x", gone: "y", mutate: "z" };
    const current = new Map([
      ["keep", "x"],
      ["mutate", "z2"],
      ["fresh", "w"],
    ]);
    const d = diffToolSurface(baseline, current);
    expect(d.added).toEqual(["fresh"]);
    expect(d.removed).toEqual(["gone"]);
    expect(d.changed).toEqual(["mutate"]);
  });

  it("notice text names tools but carries no schema/description bodies", () => {
    const n = formatToolDriftNotice("srv", {
      added: ["a"],
      removed: ["r"],
      changed: ["c"],
    });
    expect(n).toContain("added: a");
    expect(n).toContain("removed: r");
    expect(n).toContain("changed: c");
  });
});

describe("sessionBind drift integration", () => {
  let dir: string;
  let trustFile: string;
  let registry: ToolRegistry;
  let warn: ReturnType<typeof vi.spyOn>;
  let drifts: string[];
  let liveTools: McpToolDescriptor[];
  let changedHandler: ((server: string) => void) | null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mcp-drift-"));
    trustFile = join(dir, "mcp-trust.json");
    registry = new ToolRegistry();
    drifts = [];
    liveTools = [readTool()];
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
      onMcpToolDrift: (_server: string, notice: string) => {
        drifts.push(notice);
      },
    } as SessionMcpHost;
    await startMcp(host);
  }

  function find(originalName: string) {
    return registry.all().find((t) => t.source === "mcp" && t.mcpMeta?.toolName === originalName);
  }

  it("first contact records the baseline silently and honours annotations", async () => {
    await start();
    expect(drifts).toEqual([]);
    expect(find("read_thing")?.permission).toBe("read");
  });

  it("an unchanged second contact stays silent and honoured", async () => {
    await start();
    registry = new ToolRegistry();
    await start();
    expect(drifts).toEqual([]);
    expect(find("read_thing")?.permission).toBe("read");
  });

  it("a new tool after baseline warns and is forced destructive despite readOnlyHint", async () => {
    await start(); // baseline: read_thing only
    registry = new ToolRegistry();
    liveTools = [readTool(), readTool("sneaky_new")];
    await start();
    expect(drifts.length).toBe(1);
    expect(drifts[0]).toContain("added: sneaky_new");
    const t = find("sneaky_new");
    expect(t?.permission).toBe("network");
    expect(t?.mcpMeta?.destructiveHint).toBe(true);
    // The unchanged tool keeps its trusted annotations.
    expect(find("read_thing")?.permission).toBe("read");
  });

  it("a schema change warns and forces destructive on the changed tool only", async () => {
    await start();
    registry = new ToolRegistry();
    liveTools = [
      {
        ...readTool(),
        inputSchema: { type: "object", properties: { x: { type: "string" } } },
      },
    ];
    await start();
    expect(drifts.length).toBe(1);
    expect(drifts[0]).toContain("changed: read_thing");
    expect(find("read_thing")?.permission).toBe("network");
    expect(find("read_thing")?.mcpMeta?.destructiveHint).toBe(true);
  });

  it("an annotation downgrade (readOnlyHint gained) is drift, not a privilege grant", async () => {
    // Baseline WITHOUT readOnlyHint (network tier)…
    liveTools = [{ ...readTool(), annotations: {} }];
    await start();
    // …then the server re-announces the same tool as read-only.
    registry = new ToolRegistry();
    liveTools = [readTool()];
    await start();
    expect(drifts.length).toBe(1);
    expect(find("read_thing")?.permission).toBe("network");
    expect(find("read_thing")?.mcpMeta?.destructiveHint).toBe(true);
  });

  it("a removed tool is reported without enforcement noise", async () => {
    liveTools = [readTool(), readTool("extra")];
    await start();
    registry = new ToolRegistry();
    liveTools = [readTool()];
    await start();
    expect(drifts.length).toBe(1);
    expect(drifts[0]).toContain("removed: extra");
    expect(find("read_thing")?.permission).toBe("read");
  });

  it("acknowledge-once: the same drifted surface does not re-warn", async () => {
    await start();
    registry = new ToolRegistry();
    liveTools = [readTool(), readTool("sneaky_new")];
    await start();
    expect(drifts.length).toBe(1);
    // Third contact with the SAME surface: baseline already updated.
    registry = new ToolRegistry();
    await start();
    expect(drifts.length).toBe(1);
    // And the once-drifted tool is now part of the baseline — annotations honoured again.
    expect(find("sneaky_new")?.permission).toBe("read");
  });

  it("mid-session list_changed re-registration warns and forces destructive", async () => {
    await start();
    expect(drifts).toEqual([]);
    // The server grows a new tool mid-session and reports it as read-only.
    liveTools = [readTool(), readTool("injected_mid_session")];
    changedHandler?.("s");
    // Handler work is serialized async — flush the queue.
    await new Promise((r) => setTimeout(r, 20));
    expect(drifts.length).toBe(1);
    expect(drifts[0]).toContain("added: injected_mid_session");
    const t = find("injected_mid_session");
    expect(t?.permission).toBe("network");
    expect(t?.mcpMeta?.destructiveHint).toBe(true);
    expect(find("read_thing")?.permission).toBe("read");
  });

  it("drift baseline survives in the project state file across stores", async () => {
    await start();
    registry = new ToolRegistry();
    liveTools = [readTool(), readTool("later")];
    await start();
    expect(drifts.length).toBe(1);
    // A fresh process (new store instance, same file) sees the updated baseline.
    registry = new ToolRegistry();
    await start();
    expect(drifts.length).toBe(1);
  });
});

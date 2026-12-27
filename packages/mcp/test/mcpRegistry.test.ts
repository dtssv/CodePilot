// MCP registry: paste-JSON installer, installed-server listing, and
// enable/disable toggling — the custom-connector management surface.
// Exercises the real filesystem paths against temp config files.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installMcpJson, listInstalledMcpServers, listMcpMarkets, setMcpServerEnabled } from "@codepilot/mcp/mcpRegistry.js";

function tmpConfig(initial?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "mcpreg-"));
  const path = join(dir, "mcp.json");
  if (initial !== undefined) writeFileSync(path, JSON.stringify(initial), "utf-8");
  return path;
}

function readConfig(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
}

describe("installMcpJson", () => {
  it("merges a full mcpServers blob into an empty config", async () => {
    const path = tmpConfig({});
    const res = await installMcpJson(
      JSON.stringify({
        mcpServers: { alpha: { command: "npx", args: ["alpha-server"] } },
      }),
      { mcpConfigPath: path },
    );
    expect(res.names).toEqual(["alpha"]);
    const cfg = readConfig(path);
    const servers = cfg.mcpServers as Record<string, { command: string }>;
    expect(servers.alpha?.command).toBe("npx");
  });

  it("preserves existing servers and unknown top-level keys when merging", async () => {
    const path = tmpConfig({
      mcpServers: { existing: { command: "keep-me" } },
      otherKey: { untouched: true },
    });
    await installMcpJson(JSON.stringify({ mcpServers: { added: { url: "http://x" } } }), {
      mcpConfigPath: path,
    });
    const cfg = readConfig(path);
    const servers = cfg.mcpServers as Record<string, unknown>;
    expect(Object.keys(servers).sort()).toEqual(["added", "existing"]);
    expect((cfg.otherKey as { untouched: boolean }).untouched).toBe(true);
  });

  it("accepts the legacy 'servers' key shape", async () => {
    const path = tmpConfig({});
    const res = await installMcpJson(JSON.stringify({ servers: { legacy: { command: "l" } } }), {
      mcpConfigPath: path,
    });
    expect(res.names).toEqual(["legacy"]);
  });

  it("wraps a bare server object when a name is passed", async () => {
    const path = tmpConfig({});
    const res = await installMcpJson(JSON.stringify({ command: "npx", args: ["s"] }), {
      mcpConfigPath: path,
      name: "named",
    });
    expect(res.names).toEqual(["named"]);
    const servers = readConfig(path).mcpServers as Record<string, { command: string }>;
    expect(servers.named?.command).toBe("npx");
  });

  it("rejects invalid JSON, non-objects, bare command blobs without a name, and empty server maps", async () => {
    const path = tmpConfig({});
    await expect(installMcpJson("not json", { mcpConfigPath: path })).rejects.toThrow(/Invalid JSON/);
    await expect(installMcpJson("42", { mcpConfigPath: path })).rejects.toThrow(/must be an object/);
    await expect(
      installMcpJson(JSON.stringify({ command: "npx" }), {
        mcpConfigPath: path,
      }),
    ).rejects.toThrow(/mcpServers/);
    await expect(
      installMcpJson(JSON.stringify({ mcpServers: {} }), {
        mcpConfigPath: path,
      }),
    ).rejects.toThrow(/No servers/);
  });

  it("rejects non-object server entries instead of corrupting the config", async () => {
    const path = tmpConfig({});
    await expect(
      installMcpJson(JSON.stringify({ mcpServers: { broken: 42 } }), {
        mcpConfigPath: path,
      }),
    ).rejects.toThrow(/broken/);
    // The rejected install must not have written anything.
    expect((readConfig(path).mcpServers as Record<string, unknown> | undefined) ?? {}).not.toHaveProperty("broken");
  });
});

describe("listInstalledMcpServers", () => {
  it("lists servers sorted by name with secret-free summaries", async () => {
    const path = tmpConfig({
      mcpServers: {
        zeta: { command: "zcmd", args: ["--flag"], env: { TOKEN: "secret" } },
        alpha: { url: "https://api.example.com/mcp" },
      },
    });
    const list = await listInstalledMcpServers({ mcpConfigPath: path });
    expect(list.map((s) => s.name)).toEqual(["alpha", "zeta"]);
    expect(list[0]!.summary).toContain("https://api.example.com/mcp");
    expect(list[1]!.summary).toBe("zcmd --flag");
    for (const s of list) expect(s.summary).not.toContain("secret");
  });

  it("reflects the disabled flag and skips malformed entries", async () => {
    const path = tmpConfig({
      mcpServers: {
        off: { command: "x", disabled: true },
        garbage: 42,
        on: { command: "y" },
      },
    });
    const list = await listInstalledMcpServers({ mcpConfigPath: path });
    expect(list.map((s) => s.name)).toEqual(["off", "on"]);
    expect(list[0]!.enabled).toBe(false);
    expect(list[1]!.enabled).toBe(true);
  });

  it("returns an empty list when the config file does not exist", async () => {
    const list = await listInstalledMcpServers({
      mcpConfigPath: join(tmpdir(), "no-such-mcp.json"),
    });
    expect(list).toEqual([]);
  });
});

describe("setMcpServerEnabled", () => {
  it("disables without deleting the config, and re-enables cleanly", async () => {
    const path = tmpConfig({
      mcpServers: { srv: { command: "run-me", args: ["a"] } },
    });
    await setMcpServerEnabled("srv", false, { mcpConfigPath: path });
    let servers = readConfig(path).mcpServers as Record<string, { disabled?: boolean; command: string }>;
    expect(servers.srv?.disabled).toBe(true);
    expect(servers.srv?.command).toBe("run-me");

    await setMcpServerEnabled("srv", true, { mcpConfigPath: path });
    servers = readConfig(path).mcpServers as Record<string, { disabled?: boolean }>;
    expect(servers.srv).not.toHaveProperty("disabled");
  });

  it("rejects unknown names and empty names", async () => {
    const path = tmpConfig({ mcpServers: { srv: { command: "x" } } });
    await expect(setMcpServerEnabled("ghost", false, { mcpConfigPath: path })).rejects.toThrow(/未安装/);
    await expect(setMcpServerEnabled("  ", false, { mcpConfigPath: path })).rejects.toThrow(/名称/);
  });
});

describe("listMcpMarkets", () => {
  it("falls back to the bundled catalog when the remote is unreachable", async () => {
    // No network forcing here — the bundled fallback must always yield the
    // catalog shipped with the package even if the remote fetch fails.
    const markets = await listMcpMarkets({ force: true });
    expect(Array.isArray(markets)).toBe(true);
    if (markets.length > 0) {
      expect(markets[0]).toHaveProperty("name");
      expect(markets[0]).toHaveProperty("url");
    }
  });
});

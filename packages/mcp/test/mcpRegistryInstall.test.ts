// installMcpJson paste-input trust boundary: malformed blobs must be rejected
// with actionable errors rather than written into mcp.json as corruption that
// only surfaces later as confusing load failures.

import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { installMcpJson } from "@codepilot/mcp/mcpRegistry.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function tmpConfig(): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-mcpreg-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "mcp.json");
}

describe("installMcpJson", () => {
  it("invalid JSON rejects with paste guidance", async () => {
    await expect(installMcpJson("{not json", { mcpConfigPath: tmpConfig() })).rejects.toThrow(/Invalid JSON/);
  });

  it("non-object JSON rejects", async () => {
    await expect(installMcpJson("[1,2]", { mcpConfigPath: tmpConfig() })).rejects.toThrow(/object/);
  });

  it("bare server object without a name rejects with instructions", async () => {
    await expect(
      installMcpJson(JSON.stringify({ command: "npx", args: ["x"] }), {
        mcpConfigPath: tmpConfig(),
      }),
    ).rejects.toThrow(/server name/);
  });

  it("bare server object with an explicit name installs under that name", async () => {
    const path = tmpConfig();
    const out = await installMcpJson(JSON.stringify({ command: "npx", args: ["x"] }), {
      mcpConfigPath: path,
      name: "myserver",
    });
    expect(out.names).toEqual(["myserver"]);
    const written = JSON.parse(readFileSync(path, "utf-8"));
    expect(written.mcpServers.myserver.command).toBe("npx");
  });

  it("mcpServers map installs each entry", async () => {
    const path = tmpConfig();
    const out = await installMcpJson(
      JSON.stringify({
        mcpServers: { a: { command: "x" }, b: { url: "http://h" } },
      }),
      { mcpConfigPath: path },
    );
    expect(out.names).toEqual(["a", "b"]);
  });

  it("legacy servers map shape is accepted", async () => {
    const path = tmpConfig();
    const out = await installMcpJson(JSON.stringify({ servers: { a: { command: "x" } } }), {
      mcpConfigPath: path,
    });
    expect(out.names).toEqual(["a"]);
  });

  it("non-object entries are rejected rather than written as corruption", async () => {
    await expect(
      installMcpJson(JSON.stringify({ mcpServers: { a: "not-an-object" } }), {
        mcpConfigPath: tmpConfig(),
      }),
    ).rejects.toThrow(/must be an object/);
  });

  it("empty incoming map rejects", async () => {
    await expect(
      installMcpJson(JSON.stringify({ mcpServers: {} }), {
        mcpConfigPath: tmpConfig(),
      }),
    ).rejects.toThrow(/No servers/);
  });

  it("install merges into existing config preserving other servers and keys", async () => {
    const path = tmpConfig();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        mcpServers: { existing: { command: "e" } },
        otherKey: 1,
      }),
    );
    await installMcpJson(JSON.stringify({ mcpServers: { added: { command: "a" } } }), { mcpConfigPath: path });
    const written = JSON.parse(readFileSync(path, "utf-8"));
    expect(written.mcpServers.existing.command).toBe("e");
    expect(written.mcpServers.added.command).toBe("a");
    expect(written.otherKey).toBe(1);
  });
});

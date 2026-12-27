// Per-tool exposure write-back: the override lands inside the server entry's
// toolExposure map in the defining file, preserving everything else; removal
// drops the key, and the map itself when it turns empty.

import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { setMcpToolExposureInConfig } from "@codepilot/mcp/mcpToggle.js";

function setup(files: Record<string, object>): string {
  const dir = mkdtempSync(join(tmpdir(), "mcp-tool-exposure-"));
  for (const [rel, doc] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, JSON.stringify(doc, null, 2));
  }
  return dir;
}

describe("setMcpToolExposureInConfig", () => {
  it("creates the toolExposure map when absent, preserving server fields", async () => {
    const dir = setup({
      ".mcp.json": {
        mcpServers: { github: { url: "https://x", exposure: "hidden" } },
        unrelated: "keep-me",
      },
    });
    await setMcpToolExposureInConfig(dir, "github", "get_issue", "direct");
    const doc = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf-8"));
    expect(doc.mcpServers.github.toolExposure).toEqual({ get_issue: "direct" });
    expect(doc.mcpServers.github.exposure).toBe("hidden");
    expect(doc.mcpServers.github.url).toBe("https://x");
    expect(doc.unrelated).toBe("keep-me");
  });

  it("merges into an existing map without dropping sibling overrides", async () => {
    const dir = setup({
      ".mcp.json": {
        mcpServers: {
          github: { command: "x", toolExposure: { "get_*": "direct" } },
        },
      },
    });
    await setMcpToolExposureInConfig(dir, "github", "delete_repo", "hidden");
    const doc = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf-8"));
    expect(doc.mcpServers.github.toolExposure).toEqual({
      "get_*": "direct",
      delete_repo: "hidden",
    });
  });

  it("undefined removes the key, and the empty map with it", async () => {
    const dir = setup({
      ".mcp.json": {
        mcpServers: {
          a: { command: "x", toolExposure: { only: "direct" } },
          b: { command: "y", toolExposure: { one: "direct", two: "hidden" } },
        },
      },
    });
    await setMcpToolExposureInConfig(dir, "a", "only", undefined);
    await setMcpToolExposureInConfig(dir, "b", "one", undefined);
    const doc = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf-8"));
    expect(doc.mcpServers.a.toolExposure).toBeUndefined();
    expect(doc.mcpServers.a.command).toBe("x");
    expect(doc.mcpServers.b.toolExposure).toEqual({ two: "hidden" });
  });

  it("rejects empty names and unknown servers", async () => {
    const dir = setup({ ".mcp.json": { mcpServers: {} } });
    await expect(setMcpToolExposureInConfig(dir, "", "t", "direct")).rejects.toThrow(/empty MCP server name/);
    await expect(setMcpToolExposureInConfig(dir, "srv", " ", "direct")).rejects.toThrow(/empty tool name/);
    await expect(setMcpToolExposureInConfig(dir, "ghost", "t", "direct")).rejects.toThrow(/not defined/);
  });
});

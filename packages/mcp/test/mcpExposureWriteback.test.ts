import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { setMcpServerExposureInConfig } from "@codepilot/mcp/mcpToggle.js";

function setup(files: Record<string, object>): string {
  const dir = mkdtempSync(join(tmpdir(), "mcp-exposure-"));
  for (const [rel, doc] of Object.entries(files)) {
    const p = join(dir, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, JSON.stringify(doc, null, 2));
  }
  return dir;
}

describe("setMcpServerExposureInConfig", () => {
  it("writes exposure to the defining file, preserving unrelated content", async () => {
    const dir = setup({
      ".mcp.json": {
        mcpServers: {
          github: { url: "https://x", toolExposure: { "get_*": "direct" } },
          other: { command: "y" },
        },
        unrelated: "keep-me",
      },
    });
    await setMcpServerExposureInConfig(dir, "github", "hidden");
    const doc = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf-8"));
    expect(doc.mcpServers.github.exposure).toBe("hidden");
    expect(doc.mcpServers.github.toolExposure).toEqual({ "get_*": "direct" });
    expect(doc.mcpServers.other).toEqual({ command: "y" });
    expect(doc.unrelated).toBe("keep-me");
  });

  it("undefined removes the key — back to the codemode default", async () => {
    const dir = setup({
      ".mcp.json": {
        mcpServers: { srv: { command: "x", exposure: "hidden" } },
      },
    });
    await setMcpServerExposureInConfig(dir, "srv", undefined);
    const doc = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf-8"));
    expect(doc.mcpServers.srv.exposure).toBeUndefined();
    expect(doc.mcpServers.srv.command).toBe("x");
  });

  it("project file beats user-level when both define the server", async () => {
    const dir = setup({
      ".mcp.json": { mcpServers: { srv: { command: "x" } } },
    });
    const result = await setMcpServerExposureInConfig(dir, "srv", "direct");
    expect(result.path).toBe(join(dir, ".mcp.json"));
  });

  it("throws when no file defines the server", async () => {
    const dir = setup({ ".mcp.json": { mcpServers: {} } });
    await expect(setMcpServerExposureInConfig(dir, "ghost", "direct")).rejects.toThrow(/not defined/);
  });
});

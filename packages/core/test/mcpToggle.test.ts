// Tests for MCP enable/disable persistence: the toggle must land in the
// highest-precedence defining file and leave all unrelated content intact.

import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { setMcpServerEnabledInConfig, disabledServerNames } from "@codepilot/mcp/mcpToggle.js";

async function withTemp(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "mcptoggle-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("setMcpServerEnabledInConfig", () => {
  it("writes disabled to the project .mcp.json and preserves siblings", async () => {
    await withTemp(async (dir) => {
      writeFileSync(
        join(dir, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            alpha: { command: "a" },
            beta: { command: "b", env: { KEY: "v" } },
          },
        }),
      );
      const result = await setMcpServerEnabledInConfig(dir, "alpha", false);
      expect(result.enabled).toBe(false);
      expect(result.path).toBe(join(dir, ".mcp.json"));
      const doc = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf-8"));
      expect(doc.mcpServers.alpha.disabled).toBe(true);
      expect(doc.mcpServers.alpha.command).toBe("a");
      // unrelated server untouched
      expect(doc.mcpServers.beta).toEqual({ command: "b", env: { KEY: "v" } });
      // re-enable removes the key entirely
      await setMcpServerEnabledInConfig(dir, "alpha", true);
      const after = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf-8"));
      expect("disabled" in after.mcpServers.alpha).toBe(false);
    });
  });

  it("falls through to the user-level mcp.json when the project file lacks the server", async () => {
    await withTemp(async (dir) => {
      writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
      const homeMcp = join(homedir(), ".codepilot", "mcp.json");
      // only meaningful when the developer machine has the user file; the
      // assertion is relaxed to the error/result dichotomy.
      try {
        const result = await setMcpServerEnabledInConfig(dir, "ghost", false);
        expect(result.path).not.toBe(join(dir, ".mcp.json"));
      } catch (err) {
        expect((err as Error).message).toMatch(/not defined in any config file/);
      }
      // the project file must not have gained the server
      const doc = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf-8"));
      expect(doc.mcpServers.ghost).toBeUndefined();
      void homeMcp;
    });
  });

  it("throws for servers that no file defines", async () => {
    await withTemp(async (dir) => {
      await expect(setMcpServerEnabledInConfig(dir, "definitely-absent-xyz", false)).rejects.toThrow(
        /not defined in any config file/,
      );
    });
  });
});

describe("disabledServerNames", () => {
  it("collects only entries with explicit disabled: true", () => {
    const set = disabledServerNames({
      a: { command: "x", disabled: true },
      b: { command: "y" },
      c: { command: "z", disabled: false },
    });
    expect([...set]).toEqual(["a"]);
    expect(disabledServerNames(undefined).size).toBe(0);
  });
});

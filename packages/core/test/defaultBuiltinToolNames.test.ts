import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSession, defaultBuiltinToolNames } from "../src/index.js";
import type { ToolRegistry } from "@codepilot/kernel/types.js";

const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("default builtin tool names", () => {
  it("matches the always-on tools a default session registers", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-builtin-names-"));
    dirs.push(cwd);
    const session = await createSession({
      cwd,
      config: {
        sandbox: { mode: "off" },
        browser: { enabled: false },
        codeMode: { enabled: true },
      },
    });
    try {
      const registry = (session as unknown as { toolRegistry: ToolRegistry }).toolRegistry;
      const registered = registry.names();
      const advertised = [...defaultBuiltinToolNames()].sort();
      for (const name of advertised) {
        expect(registered).toContain(name);
      }
      expect(registered).not.toContain("image_gen");
      expect(registered).not.toContain("browser_open");
    } finally {
      await session.lifecycle.dispose();
    }
  });
});

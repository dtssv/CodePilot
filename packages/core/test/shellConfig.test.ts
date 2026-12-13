// shellPath / shellCommandPrefix: the bash tool and `!`/`!!` user commands
// share one shell posture — a configured default executable plus setup
// newline-joined before every command, so aliases and version-manager
// shims resolve the same way the user's own terminal would.

import { mkdirSync, mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { bashTool } from "@codepilot/tools/bash.js";
import { execUserBash } from "../src/session/userBash.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";

function ctxWith(config: Record<string, unknown>, cwd: string): ToolContext {
  return { cwd, config, sessionId: "shelltest" } as unknown as ToolContext;
}

describe("shellCommandPrefix in the bash tool", () => {
  it("newline-joins setup before the command so exports take effect", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shellcfg-"));
    const r = await bashTool.execute(
      { command: "echo val=$CP_PREFIX_PROBE" },
      ctxWith({ shellCommandPrefix: "export CP_PREFIX_PROBE=joined" }, cwd),
    );
    expect(r.isError).not.toBe(true);
    expect(r.content).toContain("val=joined");
  });

  it("enables alias expansion — the flagship alias-file use case", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shellcfg-"));
    const r = await bashTool.execute(
      { command: "cp_test_alias" },
      ctxWith({
        shellPath: "/bin/bash",
        shellCommandPrefix: "shopt -s expand_aliases\nalias cp_test_alias='echo alias-expanded'",
      }, cwd),
    );
    expect(r.isError).not.toBe(true);
    expect(r.content).toContain("alias-expanded");
  });

  it("without a prefix the command runs as-is", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shellcfg-"));
    const r = await bashTool.execute(
      { command: "echo val=$CP_PREFIX_PROBE" },
      ctxWith({}, cwd),
    );
    expect(r.content).toContain("val=");
    expect(r.content).not.toContain("val=joined");
  });
});

describe("shellPath in the bash tool", () => {
  function makeMarkerShell(dir: string): { shellPath: string; marker: string } {
    const marker = join(dir, "shell-used.txt");
    const script = join(dir, "marker-shell.sh");
    writeFileSync(script, `#!/bin/sh\necho used > "${marker}"\nexec /bin/sh "$@"\n`, "utf-8");
    chmodSync(script, 0o755);
    return { shellPath: script, marker };
  }

  it("runs commands through the configured executable", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shellcfg-"));
    const { shellPath, marker } = makeMarkerShell(cwd);
    const r = await bashTool.execute({ command: "echo hi" }, ctxWith({ shellPath }, cwd));
    expect(r.content).toContain("hi");
    expect(existsSync(marker)).toBe(true);
  });

  it("a per-call shell argument wins over the configured default", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shellcfg-"));
    const { shellPath, marker } = makeMarkerShell(cwd);
    const r = await bashTool.execute(
      { command: "echo hi", shell: "/bin/sh" },
      ctxWith({ shellPath }, cwd),
    );
    expect(r.content).toContain("hi");
    expect(existsSync(marker)).toBe(false);
  });
});

describe("shellCommandPrefix in user-facing ! commands", () => {
  it("applies the same setup to execUserBash", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shellcfg-"));
    const result = await execUserBash("echo val=$CP_UB_PREFIX", cwd, {
      commandPrefix: "export CP_UB_PREFIX=user-joined",
    });
    expect(result.output).toContain("val=user-joined");
  });

  it("uses the configured shell for user commands", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "shellcfg-"));
    const marker = join(cwd, "ub-shell.txt");
    const script = join(cwd, "marker-shell.sh");
    writeFileSync(script, `#!/bin/sh\necho used > "${marker}"\nexec /bin/sh "$@"\n`, "utf-8");
    chmodSync(script, 0o755);
    const result = await execUserBash("echo hi", cwd, { shell: script });
    expect(result.output).toContain("hi");
    expect(existsSync(marker)).toBe(true);
  });
});

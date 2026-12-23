import { describe, expect, it, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommandHook } from "@codepilot/hooks/hooks-handlers.js";
import { writeHookScript } from "./helpers/hookScript.js";

// Probe scripts run through `sh` so the echo expansion is real shell semantics
// on every platform — an inline `$VAR` command would be parsed by cmd.exe on
// Windows, which does not expand dollar-style variables at all.
describe("command hook environment", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function probeCwd(): string {
    dir = mkdtempSync(join(tmpdir(), "hook-env-"));
    return dir;
  }

  it("strips credential-shaped variables by default", async () => {
    process.env.HOOK_TEST_API_KEY = "secret-value";
    process.env.HOOK_TEST_PLAIN = "plain-value";
    const cwd = probeCwd();
    try {
      const script = writeHookScript(
        cwd,
        "probe.sh",
        '#!/bin/sh\necho "key=$HOOK_TEST_API_KEY plain=$HOOK_TEST_PLAIN"\n',
      );
      const res = await runCommandHook(script.command, {}, cwd);
      expect(res.stdout).toContain("key= plain=plain-value");
    } finally {
      delete process.env.HOOK_TEST_API_KEY;
      delete process.env.HOOK_TEST_PLAIN;
    }
  });

  it("envPassthrough re-admits a named credential variable", async () => {
    process.env.HOOK_TEST_API_KEY = "secret-value";
    const cwd = probeCwd();
    try {
      const script = writeHookScript(
        cwd,
        "probe.sh",
        '#!/bin/sh\necho "key=$HOOK_TEST_API_KEY"\n',
      );
      const res = await runCommandHook(
        script.command,
        {},
        cwd,
        10_000,
        undefined,
        ["HOOK_TEST_API_KEY"],
      );
      expect(res.stdout).toContain("key=secret-value");
    } finally {
      delete process.env.HOOK_TEST_API_KEY;
    }
  });
});

// bash tool integration: Windows-idiom failures inside the WSL Linux shell
// surface an actionable POSIX rewrite hint; escalated runs execute in native
// cmd.exe where the same idioms are correct, so the hint stays out.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashTool } from "../src/tools/index.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";

describe("bash wsl dialect guidance", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cp-wsldialect-"));
  });
  afterEach(async () => {
    // wsl.exe can outlive the shell it spawned by a beat on Windows, keeping
    // the cwd handle busy after the result is already in.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  function ctx(extra: Partial<ToolContext> = {}): ToolContext {
    return {
      cwd: dir,
      artifact: async () => "art_x",
      readArtifact: async () => "",
      sandbox: resolveSandbox({ mode: "workspace-write" }, dir),
      ...extra,
    } as ToolContext;
  }

  // `copy` fails in both dialects: cmd.exe rejects the bare form as a syntax
  // error, Linux sh has no such command at all.
  const cmdOnlyFailure = "copy";

  it("a cmd-builtin failure inside the wsl jail carries the POSIX rewrite hint", async () => {
    const res = await bashTool.execute({ command: cmdOnlyFailure, timeout: 15000 }, ctx());
    if (res.content.includes("sandbox:wsl-bwrap")) {
      expect(res.content).toContain("[wsl hint]");
      expect(res.content).toContain("cp");
    }
  });

  it("an escalated run never carries the hint — cmd.exe is the correct dialect there", async () => {
    const res = await bashTool.execute(
      { command: cmdOnlyFailure, timeout: 15000, escalate_sandbox: true },
      ctx(),
    );
    expect(res.content).not.toContain("[wsl hint]");
  });

  it("a drive-letter path failure inside the wsl jail carries the /mnt translation", async () => {
    const res = await bashTool.execute(
      { command: "cat D:\\definitely\\missing\\file.txt", timeout: 15000 },
      ctx(),
    );
    if (res.content.includes("sandbox:wsl-bwrap")) {
      expect(res.content).toContain("[wsl hint]");
      expect(res.content).toContain("/mnt/d/definitely/missing/file.txt");
    }
  });
});

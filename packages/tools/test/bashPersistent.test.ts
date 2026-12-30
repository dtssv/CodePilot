import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolContext } from "@codepilot/kernel/types.js";
import { bashTool } from "../src/bash.js";
import { bashKillTool } from "../src/bashKill.js";
import { bashOutputTool } from "../src/bashOutput.js";
import { disposePersistentShells } from "../src/bashPersistent.js";

const isWin = process.platform === "win32";

function ctx(cwd: string, sessionId: string): ToolContext {
  return {
    cwd,
    sessionId,
    scratchDir: cwd,
    artifact: async () => "art",
    readArtifact: async () => "",
    sandbox: resolveSandbox({ mode: "off" }, cwd),
  } as unknown as ToolContext;
}

describe("persistent foreground shell", () => {
  const dirs: string[] = [];
  afterEach(() => {
    disposePersistentShells();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("reuses one shell across calls while resetting cwd per command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-persist-"));
    dirs.push(dir);
    const sessionId = `persist-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const c = ctx(dir, sessionId);
    const first = await bashTool.execute({ command: `node -e "console.log('PPID=' + process.ppid)"`, timeout: 10_000 }, c);
    const second = await bashTool.execute({ command: `node -e "console.log('PPID=' + process.ppid)"`, timeout: 10_000 }, c);
    expect(first.isError).not.toBe(true);
    expect(second.isError).not.toBe(true);
    const p1 = /PPID=(\d+)/.exec(first.content.slice(first.content.indexOf("PPID=")))?.[1];
    const p2 = /PPID=(\d+)/.exec(second.content.slice(second.content.indexOf("PPID=")))?.[1];
    expect(p1).toBeTruthy();
    expect(p2).toBe(p1);

    if (isWin) {
      const set = await bashTool.execute({ command: "set CP_PERSIST=yes", timeout: 10_000 }, c);
      const read = await bashTool.execute({ command: "echo PERSIST=%CP_PERSIST%", timeout: 10_000 }, c);
      expect(set.isError).not.toBe(true);
      expect(read.content).toContain("PERSIST=yes");
    } else {
      const set = await bashTool.execute({ command: "export CP_PERSIST=yes", timeout: 10_000 }, c);
      const read = await bashTool.execute({ command: "echo PERSIST=$CP_PERSIST", timeout: 10_000 }, c);
      expect(set.isError).not.toBe(true);
      expect(read.content).toContain("PERSIST=yes");
    }

    const sub = join(dir, "sub");
    await bashTool.execute({ command: isWin ? `mkdir "${sub}"` : `mkdir -p "${sub}"`, timeout: 10_000 }, c);
    const changed = await bashTool.execute({ command: isWin ? "cd /d .." : "cd ..", timeout: 10_000 }, c);
    const cwdRead = await bashTool.execute({ command: isWin ? "cd" : "pwd", timeout: 10_000 }, c);
    expect(changed.isError).not.toBe(true);
    expect(cwdRead.content.toLowerCase()).toContain(dir.toLowerCase());
  }, 30_000);

  it("keeps nonzero exit codes and stderr separated from protocol markers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-persist-"));
    dirs.push(dir);
    const c = ctx(dir, `persist-err-${Date.now()}`);
    const failing = await bashTool.execute(
      { command: isWin ? "echo broken 1>&2 & exit /b 7" : "echo broken >&2; exit 7", timeout: 10_000 },
      c,
    );
    expect(failing.content).toContain("[exit 7]");
    expect(failing.content).toContain("broken");
    expect(failing.content).not.toContain("__CP_DONE_");
    const ok = await bashTool.execute({ command: "echo next-ok", timeout: 10_000 }, c);
    expect(ok.content).toContain("next-ok");
  }, 30_000);

  it("yields a still-running foreground command as a background job instead of blocking", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-yield-"));
    dirs.push(dir);
    writeFileSync(join(dir, "slow.cjs"), 'console.log("YIELD_MARKER"); setTimeout(() => {}, 20000);\n', "utf-8");
    const c = ctx(dir, `yield-${Date.now()}`);
    const res = await bashTool.execute({ command: "node slow.cjs", timeout: 20_000, yield_time_ms: 2_500 }, c);
    const id = res.content.match(/job_[a-f0-9]{8}/)?.[0];
    try {
      expect(res.isError).not.toBe(true);
      expect(res.content).toMatch(/still running after 2500ms; continued as background job job_/);
      expect(res.content).toContain("YIELD_MARKER");
      expect(res.structuredContent).toMatchObject({ running: true });
      expect(id).toBeTruthy();
      const out = await bashOutputTool.execute({ job_id: id! }, c);
      expect(out.isError).not.toBe(true);
      expect(out.content).toContain("YIELD_MARKER");
    } finally {
      if (id) await bashKillTool.execute({ job_id: id }, c);
    }
  }, 30_000);
});

// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching ANSI/control bytes is intentional
// Real pseudo-terminal smoke test for the TUI entry. Spawns the dev entry
// under node-pty (a real PTY, not a pipe/PassThrough), drives input, checks
// localized zh rendering, and asserts a clean exit.

import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface PtyExit {
  exitCode: number;
  signal?: number;
}

interface PtyProcess {
  onData(listener: (data: string) => void): void;
  onExit(listener: (event: PtyExit) => void): void;
  write(data: string): void;
  kill(signal?: string): void;
}

interface PtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name: string;
      cols: number;
      rows: number;
      cwd: string;
      env: Record<string, string>;
    },
  ): PtyProcess;
}

const tuiDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function loadPty(): PtyModule | null {
  if (process.platform === "win32") return null;
  try {
    const require = createRequire(join(tuiDir, "package.json"));
    try {
      const root = dirname(require.resolve("node-pty/package.json"));
      for (const rel of ["build/Release/spawn-helper", "build/Debug/spawn-helper", `prebuilds/darwin-${process.arch}/spawn-helper`]) {
        const helper = join(root, rel);
        if (existsSync(helper)) {
          try {
            chmodSync(helper, 0o755);
          } catch {
            /* ignore — spawn reports a clearer failure */
          }
        }
      }
    } catch {
      /* ignore — the node-pty require below reports availability */
    }
    return require("node-pty") as PtyModule;
  } catch {
    return null;
  }
}

const pty = loadPty();

function stripTerminalSequences(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function waitForOutput(read: () => string, needle: string, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (stripTerminalSequences(read()).includes(needle)) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label} (${JSON.stringify(needle)}); tail: ${JSON.stringify(stripTerminalSequences(read()).slice(-800))}`);
}

describe.skipIf(pty === null)("TUI PTY smoke", () => {
  it("launches under a real PTY, renders localized zh text, accepts input, and exits cleanly", async () => {
    if (pty === null) return;
    const tempRoot = mkdtempSync(join(tmpdir(), "codepilot-tui-pty-"));
    const projectDir = join(tempRoot, "project");
    mkdirSync(projectDir, { recursive: true });
    let proc: PtyProcess | undefined;
    let exitedFlag = false;
    try {
      const env: Record<string, string> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (typeof value === "string") env[key] = value;
      }
      delete env.CODEPILOT_SCREEN_READER;
      // Ink treats CI env vars as non-interactive and suppresses live frames.
      // The PTY is a real interactive terminal, so clear them for the child.
      for (const key of Object.keys(env)) {
        if (key === "CI" || key === "CONTINUOUS_INTEGRATION" || key.startsWith("CI_")) delete env[key];
      }
      env.HOME = tempRoot;
      env.TERM = "xterm-256color";
      env.LANG = "zh_CN.UTF-8";
      env.CODEPILOT_LANG = "zh_CN.UTF-8";
      env.CODEPILOT_SKIP_UPDATE = "1";
      env.CODEPILOT_NO_UPDATE = "1";

      const distCli = join(tuiDir, "dist", "cli.js");
      const entryArgs = existsSync(distCli)
        ? [distCli, "--mock", "--cwd", projectDir]
        : ["--conditions=source", "--import", "tsx", "src/cli.tsx", "--mock", "--cwd", projectDir];
      proc = pty.spawn(process.execPath, entryArgs, {
        name: "xterm-256color",
        cols: 110,
        rows: 32,
        cwd: tuiDir,
        env,
      });
      let raw = "";
      let exitInfo: PtyExit | null = null;
      const exited = new Promise<PtyExit>((resolveExit) => {
        proc!.onExit((event) => {
          exitInfo = event;
          exitedFlag = true;
          resolveExit(event);
        });
      });
      proc.onData((data) => {
        raw += data;
      });
      const read = (): string => raw;

      // Localized placeholder proves the shared zh locale reached the Ink UI.
      await waitForOutput(read, "输入任何问题", "localized composer placeholder");
      // The first-run setup overlay auto-opens; Esc skips it and stamps
      // completion with the localized confirmation notice.
      await waitForOutput(read, "欢迎使用 CodePilot", "localized setup overlay");
      proc.write("\u001b");
      await waitForOutput(read, "已跳过设置", "localized setup-skip notice");

      // Type a slash command and submit it as a separate byte chunk (the
      // PTY delivers a combined text + CR chunk as a multiline paste).
      proc.write("/plan");
      await waitForOutput(read, "/plan", "typed /plan input");
      await sleep(120);
      proc.write("\r");
      await waitForOutput(read, "（尚无计划）", "localized /plan notice");

      proc.write("/exit");
      await waitForOutput(read, "/exit", "typed /exit input");
      await sleep(120);
      proc.write("\r");
      const exit = await Promise.race([exited, sleep(10_000).then(() => null)]);
      expect(exit, "TUI did not exit after /exit").not.toBeNull();
      expect(exitInfo?.exitCode).toBe(0);
      expect(stripTerminalSequences(raw)).toContain("输入任何问题");
      expect(stripTerminalSequences(raw)).toContain("（尚无计划）");
    } finally {
      if (proc && !exitedFlag) {
        try {
          proc.kill();
        } catch {
          /* already gone */
        }
      }
      rmSync(tempRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

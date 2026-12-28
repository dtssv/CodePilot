// Behavioral tests for the node-pty loader/spawner. node-pty is a declared
// dependency of the tools package, so loading should succeed in dev and CI;
// the loader itself is fail-soft (null) for environments where the native
// addon cannot load, so tests that need a live PTY skip in that case.

import { describe, it, expect } from "vitest";
import { loadPty, spawnPtyCommand } from "../src/ptyProcess.js";

const hasPty = (await loadPty()) !== null;
const isWin = process.platform === "win32";
const shell = isWin ? (process.env.COMSPEC ?? "cmd.exe") : "/bin/sh";
const shellArgs = isWin ? ["/d", "/s", "/c"] : ["-c"];

describe("loadPty", () => {
  it("loads the node-pty module when the native addon is available", async () => {
    const pty = await loadPty();
    if (pty === null) return; // fail-soft environment — nothing more to assert
    expect(typeof pty.spawn).toBe("function");
  });

  it("caches the result across calls", async () => {
    const a = await loadPty();
    const b = await loadPty();
    expect(a).toBe(b);
  });
});

describe("spawnPtyCommand", () => {
  it.skipIf(!hasPty)(
    "spawns a shell command under a PTY and streams its output",
    async () => {
      const proc = await spawnPtyCommand({
        shell,
        shellArgs,
        command: isWin ? "echo pty-42" : "echo pty-$((40+2))",
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
      });
      expect(proc).not.toBeNull();
      if (!proc) return;
      let out = "";
      proc.onData((d) => {
        out += d;
      });
      const exit = new Promise<number>((resolve) => proc.onExit((e) => resolve(e.exitCode)));
      expect(await exit).toBe(0);
      expect(out).toContain("pty-42");
    },
    15_000,
  );

  it.skipIf(!hasPty)(
    "fills TERM/COLORTERM defaults for colour-aware children",
    async () => {
      const proc = await spawnPtyCommand({
        shell,
        shellArgs,
        command: isWin ? "echo term=%TERM% colorterm=%COLORTERM%" : 'echo "term=$TERM colorterm=$COLORTERM"',
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
      });
      if (!proc) return;
      let out = "";
      proc.onData((d) => {
        out += d;
      });
      await new Promise((resolve) => proc.onExit(resolve));
      expect(out).toContain("term=xterm-256color");
      expect(out).toContain("colorterm=truecolor");
    },
    15_000,
  );

  it.skipIf(!hasPty || isWin)(
    "clamps tiny terminal dimensions to usable minimums",
    async () => {
      const proc = await spawnPtyCommand({
        shell,
        shellArgs,
        command: "stty size 2>/dev/null || echo no-tty",
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
        cols: 1,
        rows: 1,
      });
      if (!proc) return;
      let out = "";
      proc.onData((d) => {
        out += d;
      });
      await new Promise((resolve) => proc.onExit(resolve));
      // stty prints "<rows> <cols>": clamps are rows>=5, cols>=20.
      const m = out.match(/(\d+)\s+(\d+)/);
      expect(m, `expected stty size output, got: ${out}`).toBeTruthy();
      if (!m) return;
      expect(Number(m[1])).toBeGreaterThanOrEqual(5);
      expect(Number(m[2])).toBeGreaterThanOrEqual(20);
    },
    15_000,
  );

  it.skipIf(!hasPty)(
    "propagates the child's nonzero exit code",
    async () => {
      const proc = await spawnPtyCommand({
        shell,
        shellArgs,
        command: "exit 7",
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
      });
      if (!proc) return;
      const exit = new Promise<number>((resolve) => proc.onExit((e) => resolve(e.exitCode)));
      expect(await exit).toBe(7);
    },
    15_000,
  );

  it.skipIf(!hasPty)(
    "kill() terminates a long-running child",
    async () => {
      const proc = await spawnPtyCommand({
        shell,
        shellArgs,
        command: isWin ? "ping -n 60 127.0.0.1 >nul" : "sleep 60",
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? "" },
      });
      if (!proc) return;
      const exit = new Promise<number>((resolve) => proc.onExit((e) => resolve(e.exitCode)));
      proc.kill();
      const code = await Promise.race([exit, new Promise<number>((resolve) => setTimeout(() => resolve(-1), 10_000))]);
      expect(code).not.toBe(-1);
    },
    15_000,
  );
});

// macOS-only integration test for the default strict Seatbelt read model.
// Runs real commands through sandbox-exec: common toolchains and the workspace
// must work, credentials outside the workspace must stay unreadable.

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { resolveSandbox } from "@codepilot/sandbox/policy.js";
import { wrapCommand } from "@codepilot/sandbox/wrap.js";

const exec = promisify(execFile);
const enabled = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

describe.skipIf(!enabled)("strict Seatbelt read model (sandbox-exec)", () => {
  it("allows the workspace but keeps credentials unreadable", {
    timeout: 25_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "strict-sbx-"));
    writeFileSync(join(cwd, "note.txt"), "workspace-ok");
    const policy = resolveSandbox({ mode: "workspace-write", network: "off", strictReadModel: true }, cwd);
    const run = async (cmd: string): Promise<{ code: number; out: string }> => {
      const wrapped = wrapCommand(cmd, policy, { backend: "seatbelt" });
      try {
        const { stdout } = await exec("/bin/sh", ["-c", wrapped.command], {
          cwd,
          timeout: 10_000,
        });
        return { code: 0, out: stdout.trim() };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { code: e.code ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
      }
    };
    try {
      expect(await run("cat note.txt")).toEqual({
        code: 0,
        out: "workspace-ok",
      });
      expect(await run("echo hi > out.txt && cat out.txt")).toEqual({
        code: 0,
        out: "hi",
      });
      // Common toolchains must still start under the deny-default profile.
      expect((await run("node -e 'console.log(1)'")).out).toBe("1");
      expect((await run("python3 -c 'print(2)'")).out).toBe("2");
      expect((await run("bash -lc 'echo login-ok'")).out).toContain("login-ok");
      expect((await run("git init -q && git status --porcelain")).code).toBe(0);

      const privateTmp = await run('echo tmp-ok > "$TMPDIR/seatbelt-tmp" && cat "$TMPDIR/seatbelt-tmp" && printf "\n%s" "$TMPDIR"');
      expect(privateTmp.code).toBe(0);
      expect(privateTmp.out).toContain("tmp-ok");
      expect(privateTmp.out).toContain(".codepilot");
      const hostProbe = `/tmp/cp-seatbelt-host-write-${process.pid}`;
      const hostWrite = await run(`echo x > ${hostProbe}`);
      expect(hostWrite.code).not.toBe(0);
      rmSync(hostProbe, { force: true });

      const ssh = join(homedir(), ".ssh");
      if (existsSync(ssh)) {
        const denied = await run("ls ~/.ssh");
        expect(denied.code).not.toBe(0);
        expect(denied.out).toMatch(/Operation not permitted/);
      }
      const sudoers = await run("cat /etc/sudoers");
      expect(sudoers.code).not.toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("lets git objects stay writable while hooks and config are read-only", {
    timeout: 25_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "strict-sbx-git-"));
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(cwd, ".git", "hooks"), { recursive: true });
    mkdirSync(join(cwd, ".git", "objects"), { recursive: true });
    writeFileSync(join(cwd, ".git", "config"), "[core]\n");
    const policy = resolveSandbox({ mode: "workspace-write", network: "off", strictReadModel: true }, cwd);
    const run = async (cmd: string): Promise<number> => {
      const wrapped = wrapCommand(cmd, policy, { backend: "seatbelt" });
      try {
        await exec("/bin/sh", ["-c", wrapped.command], {
          cwd,
          timeout: 10_000,
        });
        return 0;
      } catch (err) {
        return (err as { code?: number }).code ?? 1;
      }
    };
    try {
      expect(await run("echo object > .git/objects/obj")).toBe(0);
      expect(await run("echo hook > .git/hooks/pre-commit")).not.toBe(0);
      expect(await run("echo bad > .git/config")).not.toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

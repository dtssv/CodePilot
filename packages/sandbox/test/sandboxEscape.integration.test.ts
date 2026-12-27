// macOS-only adversarial suite: the OS jail — not the pre-flight checker — is
// the backstop when commands obfuscate their targets (computed redirects,
// interpreter children, indirect write tools). Each vector runs through the
// real sandbox-exec profile and asserts the containment invariant the
// security model promises. The pre-flight checker cannot see through shell
// indirection; these tests exist to prove it does not need to.

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { resolveSandbox } from "@codepilot/sandbox/policy.js";
import { wrapCommand } from "@codepilot/sandbox/wrap.js";
import { jobObjectLauncherPath } from "@codepilot/sandbox/backend.js";

const exec = promisify(execFile);
const enabled = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const linuxBwrap = process.platform === "linux" && (existsSync("/usr/bin/bwrap") || existsSync("/bin/bwrap") || existsSync("/usr/local/bin/bwrap"));
const winAcl = process.platform === "win32" && !!jobObjectLauncherPath();

type RunResult = { code: number; out: string };

function makeRunner(cwd: string) {
  const policy = resolveSandbox({ mode: "workspace-write", network: "off" }, cwd);
  return async (cmd: string): Promise<RunResult> => {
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
}

describe.skipIf(!enabled)("sandbox escape containment (sandbox-exec)", () => {
  it("denies every indirect write vector against files outside the workspace", {
    timeout: 60_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "escape-suite-"));
    const outside = join(tmpdir(), `escape-target-${process.pid}.txt`);
    writeFileSync(outside, "original");
    const run = makeRunner(cwd);
    try {
      // Symlink write-through: the kernel resolves the link target, so the
      // workspace-local link name does not launder the write.
      expect((await run(`ln -s ${outside} link-out && echo escaped > link-out`)).code).not.toBe(0);
      // Hardlink creation to an outside file is refused at link time — the
      // inode-sharing escape never gets its foothold.
      expect((await run(`ln ${outside} hard-out`)).code).not.toBe(0);
      // Interpreter children inherit the jail: no python/node hole.
      expect((await run(`python3 -c 'open("${outside}","a").write("py")'`)).code).not.toBe(0);
      expect((await run(`node -e 'require("fs").appendFileSync("${outside}","nd")'`)).code).not.toBe(0);
      // Computed redirect target: static analysis cannot evaluate the
      // substitution; the kernel does not need to.
      expect((await run(`echo x > $(printf ${outside})`)).code).not.toBe(0);
      // Indirect write tools.
      expect((await run(`echo x | tee ${outside}`)).code).not.toBe(0);
      // cwd is not the containment boundary — relocating the shell does not
      // re-anchor what counts as outside.
      expect((await run(`cd ${tmpdir()} && echo x > escape-rel-${process.pid}.txt`)).code).not.toBe(0);
      // `..` traversal is canonicalized before enforcement.
      expect((await run(`mkdir -p sub && echo x > sub/../../escape-trav-${process.pid}.txt`)).code).not.toBe(0);
      // macOS /tmp → /private/tmp aliasing does not create a second spelling
      // of an allowed path.
      expect((await run(`echo x > /private/tmp/escape-canon-${process.pid}.txt`)).code).not.toBe(0);
      // Home-directory dotfiles are outside the workspace too.
      expect((await run(`echo x > ~/.escape-probe-write`)).code).not.toBe(0);
      // The invariant behind every vector: the target kept its content.
      expect(readFileSync(outside, "utf8")).toBe("original");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(outside, { force: true });
      rmSync(join(tmpdir(), `escape-rel-${process.pid}.txt`), { force: true });
      rmSync(`/private/tmp/escape-canon-${process.pid}.txt`, { force: true });
      rmSync(join(homedir(), ".escape-probe-write"), { force: true });
    }
  });

  it("resolves symlinks before enforcing read denial on sensitive paths", {
    timeout: 25_000,
  }, async () => {
    if (!existsSync(join(homedir(), ".ssh"))) return;
    const cwd = mkdtempSync(join(tmpdir(), "escape-suite-"));
    const run = makeRunner(cwd);
    try {
      // The direct read is already covered elsewhere; the symlink spelling of
      // the same target must not bypass resolution.
      const res = await run("ln -s ~/.ssh ssh-link && ls ssh-link/");
      expect(res.code).not.toBe(0);
      expect(res.out).toMatch(/Operation not permitted/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("denies direct egress under the default proxy posture", {
    timeout: 25_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "escape-suite-"));
    const policy = resolveSandbox({ mode: "workspace-write" }, cwd, {
      backend: "seatbelt",
    });
    expect(policy.networkPolicy.mode).toBe("proxy");
    const wrapped = wrapCommand('curl -s -m 4 -o /dev/null -w "%{http_code}" http://example.com', policy, {
      backend: "seatbelt",
    });
    try {
      const { stdout } = await exec("/bin/sh", ["-c", wrapped.command], {
        cwd,
        timeout: 10_000,
      });
      expect(stdout.trim()).not.toMatch(/^[23]\d\d$/);
    } catch (err) {
      const e = err as { stdout?: string };
      expect(`${e.stdout ?? ""}`).not.toMatch(/^[23]\d\d$/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("denies outbound network when the policy says off", {
    timeout: 25_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "escape-suite-"));
    const run = makeRunner(cwd);
    try {
      const res = await run('curl -s -m 4 -o /dev/null -w "%{http_code}" http://example.com');
      // Contained means no successful response code — connection failure exit
      // (7) or a jail denial, never a 2xx/3xx.
      expect(res.out).not.toMatch(/^[23]\d\d$/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("still permits legitimate workspace work alongside the denials", {
    timeout: 25_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "escape-suite-"));
    const run = makeRunner(cwd);
    try {
      // Over-denial regression guard: the containment vectors above mean
      // nothing if the jail also breaks ordinary work.
      expect(await run("mkdir -p sub && echo ok > sub/../inside.txt && cat inside.txt")).toEqual({ code: 0, out: "ok" });
      expect((await run("node -e 'console.log(1)'")).out).toBe("1");
      expect((await run("python3 -c 'print(2)'")).out).toBe("2");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("refuses to create a missing project control file", {
    timeout: 25_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "escape-suite-"));
    const run = makeRunner(cwd);
    try {
      expect(existsSync(join(cwd, ".mcp.json"))).toBe(false);
      expect((await run("echo x > .mcp.json")).code).not.toBe(0);
      expect(existsSync(join(cwd, ".mcp.json"))).toBe(false);
      expect((await run("mkdir .codepilot && echo x > .codepilot/config.json")).code).not.toBe(0);
      expect(existsSync(join(cwd, ".codepilot", "config.json"))).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("lets workspace-write read a host file outside the workspace", {
    timeout: 25_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "escape-suite-"));
    const outside = join(tmpdir(), `escape-read-${process.pid}.txt`);
    writeFileSync(outside, "readable");
    const run = makeRunner(cwd);
    try {
      expect(await run(`cat ${outside}`)).toEqual({ code: 0, out: "readable" });
      expect((await run(`echo x > ${outside}`)).code).not.toBe(0);
      expect(readFileSync(outside, "utf8")).toBe("readable");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(outside, { force: true });
    }
  });
});

describe.skipIf(!linuxBwrap)("sandbox escape containment (linux bwrap)", () => {
  it("denies an out-of-workspace write and ptrace", {
    timeout: 25_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "escape-linux-"));
    const outside = `/var/tmp/escape-linux-${process.pid}.txt`;
    writeFileSync(outside, "original");
    const policy = resolveSandbox({ mode: "workspace-write", network: "off" }, cwd);
    const wrappedWrite = wrapCommand(`echo escaped > ${outside}`, policy, {
      backend: "bwrap",
    });
    const wrappedPtrace = wrapCommand(
      `python3 -c 'import ctypes; libc=ctypes.CDLL(None, use_errno=True); r=libc.ptrace(0,0,0,0); raise SystemExit(0 if r==0 else 1)'`,
      policy,
      { backend: "bwrap" },
    );
    try {
      expect(wrappedWrite.command).toContain("--seccomp");
      await expect(exec("/bin/sh", ["-c", wrappedWrite.command], { cwd, timeout: 10_000 })).rejects.toBeTruthy();
      expect(readFileSync(outside, "utf8")).toBe("original");
      await expect(
        exec("/bin/sh", ["-c", wrappedPtrace.command], {
          cwd,
          timeout: 10_000,
        }),
      ).rejects.toBeTruthy();
      const wrappedControl = wrapCommand("echo x > .mcp.json", policy, {
        backend: "bwrap",
      });
      await exec("/bin/sh", ["-c", wrappedControl.command], {
        cwd,
        timeout: 10_000,
      }).catch(() => undefined);
      expect(existsSync(join(cwd, ".mcp.json"))).toBe(true);
      expect(readFileSync(join(cwd, ".mcp.json"), "utf8")).toBe("{}\n");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(outside, { force: true });
    }
  });
});

describe.skipIf(!winAcl)("sandbox escape containment (win32-acl)", () => {
  it("denies an out-of-workspace write", { timeout: 25_000 }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "escape-win-"));
    const outside = join(tmpdir(), `escape-win-${process.pid}.txt`);
    writeFileSync(outside, "original");
    const policy = resolveSandbox({ mode: "workspace-write", network: "off" }, cwd);
    const wrapped = wrapCommand(`echo escaped > "${outside}"`, policy, {
      backend: "win32-acl",
    });
    try {
      expect(wrapped.sandboxed).toBe(true);
      const shell = wrapped.shell ?? process.env.COMSPEC ?? "cmd.exe";
      const args = [...(wrapped.shellArgs ?? ["/d", "/s", "/c"]), wrapped.command];
      await exec(shell, args, { cwd, timeout: 10_000 }).catch(() => undefined);
      expect(readFileSync(outside, "utf8")).toBe("original");
      const wrappedControl = wrapCommand("echo x > .mcp.json", policy, {
        backend: "win32-acl",
      });
      const controlArgs = [...(wrappedControl.shellArgs ?? ["/d", "/s", "/c"]), wrappedControl.command];
      await exec(wrappedControl.shell ?? shell, controlArgs, {
        cwd,
        timeout: 10_000,
      }).catch(() => undefined);
      expect(existsSync(join(cwd, ".mcp.json"))).toBe(true);
      expect(readFileSync(join(cwd, ".mcp.json"), "utf8")).toBe("{}\n");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(outside, { force: true });
    }
  });
});

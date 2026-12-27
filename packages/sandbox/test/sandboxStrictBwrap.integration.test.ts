// Linux-only adversarial suite for the strict read model: the bwrap mount
// construction — not the pre-flight checker — is what keeps host reads out of
// the jail. Each vector runs through a real bwrap invocation and asserts the
// containment invariant the strict model promises: the workspace and the
// system/toolchain allowlist are visible, the rest of the host is not.

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { resolveSandbox } from "@codepilot/sandbox/policy.js";
import { wrapCommand } from "@codepilot/sandbox/wrap.js";

const exec = promisify(execFile);
const enabled = process.platform === "linux" && (existsSync("/usr/bin/bwrap") || existsSync("/bin/bwrap") || existsSync("/usr/local/bin/bwrap"));

type RunResult = { code: number; out: string };

function makeRunner(cwd: string, config?: Parameters<typeof resolveSandbox>[0]) {
  const policy = resolveSandbox(
    {
      mode: "workspace-write",
      network: "off",
      strictReadModel: true,
      ...config,
    },
    cwd,
  );
  return async (cmd: string): Promise<RunResult> => {
    const wrapped = wrapCommand(cmd, policy, {
      backend: "bwrap",
      slirpPath: null,
    });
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

describe.skipIf(!enabled)("strict bwrap read containment (linux)", () => {
  it("closes the home root and unrelated host directories to reads", {
    timeout: 60_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "strict-bwrap-ws-"));
    const home = homedir();
    // A canary straight in the home root: readable on any host, never inside
    // the strict jail.
    const canary = join(home, `.strict-probe-${process.pid}`);
    writeFileSync(canary, "canary");
    const run = makeRunner(cwd);
    try {
      // The home-root canary is unreachable.
      expect((await run(`cat ${canary} 2>&1`)).code).not.toBe(0);
      expect((await run(`cat ${canary} 2>/dev/null`)).out).not.toContain("canary");
      // Listing the home root exposes nothing of the host's content.
      const ls = await run(`ls ${home} 2>/dev/null`);
      expect(ls.out).not.toContain(".ssh");
      // Another project directory outside the workspace is invisible: even
      // /var/log and /root carry no read surface into the jail.
      expect((await run(`ls /root 2>&1`)).out).not.toMatch(/bin|etc/);
      expect((await run(`cat /var/log/syslog 2>/dev/null; echo rc=$?`)).out).not.toContain("rc=0");
      // Credential paths stay masked even where their parent tree is mounted.
      expect((await run(`cat ${join(home, ".ssh", "id_rsa")} 2>/dev/null; echo rc=$?`)).out).toContain("rc=1");
    } finally {
      rmSync(canary, { force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("keeps the userland and the workspace functional", {
    timeout: 60_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "strict-bwrap-ws-"));
    writeFileSync(join(cwd, "in.txt"), "inside");
    const run = makeRunner(cwd);
    try {
      // Coreutils through /usr/bin, shell builtins, and workspace reads work.
      expect((await run("cat in.txt")).out).toBe("inside");
      expect((await run("echo hi | wc -c")).out).toBe("3");
      // Workspace writes land.
      expect((await run("echo made > made.txt && cat made.txt")).out).toBe("made");
      // User resolution and toolchain lookups do not crash (etc is mounted).
      expect((await run("id -u >/dev/null 2>&1; echo rc=$?")).out).toContain("rc=0");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("honors readablePaths as the escape hatch", {
    timeout: 60_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "strict-bwrap-ws-"));
    const extra = mkdtempSync(join(tmpdir(), "strict-bwrap-extra-"));
    writeFileSync(join(extra, "ref.txt"), "reference");
    try {
      const closed = makeRunner(cwd);
      expect((await closed(`cat ${join(extra, "ref.txt")} 2>/dev/null; echo rc=$?`)).out).toContain("rc=1");
      const open = makeRunner(cwd, { readablePaths: [extra] });
      expect((await open(`cat ${join(extra, "ref.txt")}`)).out).toBe("reference");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(extra, { recursive: true, force: true });
    }
  });

  it("keeps indirect write vectors contained under the strict mount set", {
    timeout: 60_000,
  }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "strict-bwrap-ws-"));
    const outside = join(tmpdir(), `strict-write-target-${process.pid}.txt`);
    writeFileSync(outside, "original");
    const run = makeRunner(cwd);
    try {
      // Private /tmp is a writable overlay, so a redirect at the host temp path
      // can exit 0 inside the jail. Containment is the host file staying put.
      await run(`echo escaped > ${outside}`);
      await run(`echo x | tee ${outside}`);
      await run(`python3 -c 'open("${outside}","a").write("py")' 2>/dev/null`);
      expect(readFileSync(outside, "utf-8")).toBe("original");
    } finally {
      rmSync(outside, { force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

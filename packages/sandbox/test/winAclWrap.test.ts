// Structural tests for the win32-acl wrap branch: the composition handed to
// the process spawner must match the helper CLI contract, and grant failures
// must fail closed rather than fall back to bare execution. Cross-platform
// through the jobobjectPath seam plus the injected helper runner — no real
// helper binary or Windows host required. Enforcement itself is verified
// against the real helper on Windows hosts.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { wrapCommand } from "@codepilot/sandbox/wrap.js";
import {
  capabilitySidForPath,
  resetWinAclGrantCache,
  setWinAclHelperRunnerForTests,
} from "@codepilot/sandbox/winAcl.js";
import type { ResolvedSandbox } from "@codepilot/contracts/sandbox.js";

function makePolicy(workspace: string, tmp: string): ResolvedSandbox {
  return {
    mode: "workspace-write",
    writableRoots: [workspace],
    network: true,
    networkPolicy: { mode: "full", allow: [], allowPorts: [], denyLog: false },
    privateTmpDir: tmp,
    tmpWrite: "private",
    fallback: "deny",
    protectedSubpaths: [],
    controlPaths: [],
  } as unknown as ResolvedSandbox;
}

describe("win32-acl wrap composition", () => {
  let scratch: string;
  let workspace: string;
  let tmp: string;
  const scratches: string[] = [];

  beforeEach(() => {
    resetWinAclGrantCache();
    scratch = mkdtempSync(join(tmpdir(), "cp-winacl-wrap-"));
    scratches.push(scratch);
    workspace = join(scratch, "ws");
    tmp = join(scratch, "tmp");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(tmp, { recursive: true });
  });

  afterEach(() => {
    setWinAclHelperRunnerForTests(null);
    for (const dir of scratches.splice(0)) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });

  function grantFriendlyRunner() {
    return (_helper: string, args: string[]): { code: number; stderr: string } => {
      // Emulate the helper's exact-entry idempotence requirement: grant
      // succeeds for existing paths, fails otherwise.
      if (args[0] === "acl" && args[1] === "grant") {
        return existsSync(args[2]) ? { code: 0, stderr: "" } : { code: 1, stderr: "no such path" };
      }
      return { code: 0, stderr: "" };
    };
  }

  it("composes helper invocation matching the CLI contract", () => {
    setWinAclHelperRunnerForTests(grantFriendlyRunner());
    const helperPath = join(scratch, "codepilot-jobobject.exe");
    const wrapped = wrapCommand("echo hello", makePolicy(workspace, tmp), {
      backend: "win32-acl",
      jobobjectPath: helperPath,
    });
    expect(wrapped.sandboxed).toBe(true);
    expect(wrapped.backend).toBe("win32-acl");
    expect(wrapped.shell).toBe(helperPath);
    expect(wrapped.command).toBe("echo hello");
    const args = wrapped.shellArgs!;
    expect(args[0]).toBe("run");
    // Each granted target contributes its own hash-derived capability SID.
    const wsSid = capabilitySidForPath(workspace);
    const tmpSid = capabilitySidForPath(tmp);
    expect(args).toContain("--sid");
    const sidValues = args.filter((a, i) => i > 0 && args[i - 1] === "--sid");
    expect(sidValues).toContain(wsSid);
    expect(sidValues).toContain(tmpSid);
    // TEMP redirection into the granted scratch dir, then the separator.
    const tempdirIdx = args.indexOf("--tempdir");
    expect(tempdirIdx).toBeGreaterThan(-1);
    expect(args[tempdirIdx + 1]).toBe(tmp);
    expect(args[args.length - 1]).toBe("--");
  });

  it("derives a stable SID per path across wraps", () => {
    setWinAclHelperRunnerForTests(grantFriendlyRunner());
    const helperPath = join(scratch, "codepilot-jobobject.exe");
    const first = wrapCommand("a", makePolicy(workspace, tmp), { backend: "win32-acl", jobobjectPath: helperPath });
    resetWinAclGrantCache();
    const second = wrapCommand("b", makePolicy(workspace, tmp), { backend: "win32-acl", jobobjectPath: helperPath });
    const sidsOf = (args: string[]) => args.filter((a, i) => i > 0 && args[i - 1] === "--sid");
    expect(sidsOf(first.shellArgs!)).toEqual(sidsOf(second.shellArgs!));
  });

  it("fails closed when a grant cannot be established", () => {
    setWinAclHelperRunnerForTests(() => ({ code: 1, stderr: "access denied writing SD" }));
    const helperPath = join(scratch, "codepilot-jobobject.exe");
    const wrapped = wrapCommand("echo hello", makePolicy(workspace, tmp), {
      backend: "win32-acl",
      jobobjectPath: helperPath,
    });
    // The refusal must be a command that reports the denial and exits — never
    // a bare execution of the original command.
    expect(wrapped.sandboxed).toBe(false);
    expect(wrapped.command).not.toBe("echo hello");
    expect(wrapped.command).toContain("denied");
    expect(wrapped.command).toContain("exit 126");
  });

  it("does not invoke the helper when the jobobject binary is absent", () => {
    let invoked = false;
    setWinAclHelperRunnerForTests(() => {
      invoked = true;
      return { code: 0, stderr: "" };
    });
    const wrapped = wrapCommand("echo hello", makePolicy(workspace, tmp), {
      backend: "win32-acl",
      jobobjectPath: null,
    });
    expect(invoked).toBe(false);
    // Absent helper with fallback=deny: the command must not run bare.
    expect(wrapped.sandboxed).toBe(false);
  });
});

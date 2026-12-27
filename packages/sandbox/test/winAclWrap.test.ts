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
import { capabilitySidForPath, resetWinAclGrantCache, setWinAclHelperRunnerForTests } from "../src/winAcl.js";
import { setWinAclNetProvisionedForTests } from "@codepilot/sandbox/backend.js";
import type { ResolvedSandbox } from "@codepilot/contracts/sandbox.js";

function makePolicy(workspace: string, tmp: string, protectedSubpaths: string[] = []): ResolvedSandbox {
  return {
    mode: "workspace-write",
    writableRoots: [workspace],
    network: true,
    networkPolicy: { mode: "full", allow: [], allowPorts: [], denyLog: false },
    privateTmpDir: tmp,
    tmpWrite: "private",
    fallback: "deny",
    protectedSubpaths,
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
    setWinAclNetProvisionedForTests(null);
    for (const dir of scratches.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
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
    const sidValues = args.filter((_a, i) => i > 0 && args[i - 1] === "--sid");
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
    const first = wrapCommand("a", makePolicy(workspace, tmp), {
      backend: "win32-acl",
      jobobjectPath: helperPath,
    });
    resetWinAclGrantCache();
    const second = wrapCommand("b", makePolicy(workspace, tmp), {
      backend: "win32-acl",
      jobobjectPath: helperPath,
    });
    const sidsOf = (args: string[]) => args.filter((_a, i) => i > 0 && args[i - 1] === "--sid");
    expect(sidsOf(first.shellArgs!)).toEqual(sidsOf(second.shellArgs!));
  });

  it("fails closed when a grant cannot be established", () => {
    setWinAclHelperRunnerForTests(() => ({
      code: 1,
      stderr: "access denied writing SD",
    }));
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

  it("routes network-denied commands through run-net when provisioned", () => {
    setWinAclHelperRunnerForTests(grantFriendlyRunner());
    setWinAclNetProvisionedForTests(true);
    const helperPath = join(scratch, "codepilot-jobobject.exe");
    const policy = makePolicy(workspace, tmp);
    policy.network = false;
    policy.networkPolicy = {
      mode: "off",
      allow: [],
      allowPorts: [],
      denyLog: false,
    };
    const wrapped = wrapCommand("echo hello", policy, {
      backend: "win32-acl",
      jobobjectPath: helperPath,
    });
    expect(wrapped.sandboxed).toBe(true);
    expect(wrapped.shellArgs![0]).toBe("run-net");
  });

  it("fails closed for network-denied commands when unprovisioned", () => {
    setWinAclHelperRunnerForTests(grantFriendlyRunner());
    setWinAclNetProvisionedForTests(false);
    const helperPath = join(scratch, "codepilot-jobobject.exe");
    const policy = makePolicy(workspace, tmp);
    policy.network = false;
    policy.networkPolicy = {
      mode: "off",
      allow: [],
      allowPorts: [],
      denyLog: false,
    };
    const wrapped = wrapCommand("echo hello", policy, {
      backend: "win32-acl",
      jobobjectPath: helperPath,
    });
    expect(wrapped.sandboxed).toBe(false);
    expect(wrapped.command).not.toBe("echo hello");
    expect(wrapped.command).toContain("denied");
    expect(wrapped.command).toContain("setup-elevated");
    expect(wrapped.command).toContain("exit 126");
  });

  it("injects proxy egress variables through the logon chain when provisioned", () => {
    setWinAclHelperRunnerForTests(grantFriendlyRunner());
    setWinAclNetProvisionedForTests(true);
    const helperPath = join(scratch, "codepilot-jobobject.exe");
    const policy = makePolicy(workspace, tmp);
    policy.networkPolicy = {
      mode: "proxy",
      allow: ["api.example.com"],
      allowPorts: [443],
      denyLog: false,
    };
    (policy as { proxyUrl?: string }).proxyUrl = "http://127.0.0.1:48123";
    const wrapped = wrapCommand("echo hello", policy, {
      backend: "win32-acl",
      jobobjectPath: helperPath,
    });
    expect(wrapped.sandboxed).toBe(true);
    const args = wrapped.shellArgs!;
    expect(args[0]).toBe("run-net");
    const setenvs = args.filter((_a, i) => i > 0 && args[i - 1] === "--setenv");
    expect(setenvs).toContain("HTTP_PROXY=http://127.0.0.1:48123");
    expect(setenvs).toContain("https_proxy=http://127.0.0.1:48123");
    expect(setenvs).toContain("NO_PROXY=");
    // The separator stays last — the command line proper is never conflated
    // with the injection flags.
    expect(args[args.length - 1]).toBe("--");
  });

  it("keeps the plain run verb when the network posture is full", () => {
    setWinAclHelperRunnerForTests(grantFriendlyRunner());
    setWinAclNetProvisionedForTests(true);
    const helperPath = join(scratch, "codepilot-jobobject.exe");
    const wrapped = wrapCommand("echo hello", makePolicy(workspace, tmp), {
      backend: "win32-acl",
      jobobjectPath: helperPath,
    });
    expect(wrapped.sandboxed).toBe(true);
    expect(wrapped.shellArgs![0]).toBe("run");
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

describe("win32-acl protected-subpath carve", () => {
  let scratch: string;
  let workspace: string;
  let tmp: string;
  let hooks: string;
  const scratches: string[] = [];

  beforeEach(() => {
    resetWinAclGrantCache();
    scratch = mkdtempSync(join(tmpdir(), "cp-winacl-carve-"));
    scratches.push(scratch);
    workspace = join(scratch, "ws");
    tmp = join(scratch, "tmp");
    hooks = join(workspace, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    mkdirSync(tmp, { recursive: true });
  });

  afterEach(() => {
    setWinAclHelperRunnerForTests(null);
    for (const dir of scratches.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  });

  /** Runner recording every invocation; grant+carve succeed for existing paths. */
  function recordingRunner(calls: string[][]) {
    return (_helper: string, args: string[]): { code: number; stderr: string } => {
      calls.push([...args]);
      if ((args[1] === "grant" || args[1] === "carve") && !existsSync(args[2])) {
        return { code: 1, stderr: "no such path" };
      }
      return { code: 0, stderr: "" };
    };
  }

  it("carves each existing protected subpath with the containing root's capability SID", () => {
    const calls: string[][] = [];
    setWinAclHelperRunnerForTests(recordingRunner(calls));
    const helperPath = join(scratch, "codepilot-jobobject.exe");
    const wrapped = wrapCommand("echo hello", makePolicy(workspace, tmp, [hooks]), {
      backend: "win32-acl",
      jobobjectPath: helperPath,
    });
    expect(wrapped.sandboxed).toBe(true);
    const carves = calls.filter((c) => c[0] === "acl" && c[1] === "carve");
    // The write that reaches hooks inside the jail rides the workspace root's
    // inherited grant — so the deny must name the ROOT's capability SID, never
    // the hooks path's own (unused) one.
    expect(carves).toEqual([["acl", "carve", hooks, capabilitySidForPath(workspace)]]);
  });

  it("skips carve for protected paths that do not exist on disk", () => {
    const calls: string[][] = [];
    setWinAclHelperRunnerForTests(recordingRunner(calls));
    const missing = join(workspace, ".git", "nonexistent-protected");
    const wrapped = wrapCommand("echo hello", makePolicy(workspace, tmp, [missing]), {
      backend: "win32-acl",
      jobobjectPath: join(scratch, "codepilot-jobobject.exe"),
    });
    expect(wrapped.sandboxed).toBe(true);
    expect(calls.filter((c) => c[1] === "carve")).toEqual([]);
  });

  it("fails closed when a carve cannot be established", () => {
    setWinAclHelperRunnerForTests((_h, args) => (args[1] === "carve" ? { code: 1, stderr: "access denied writing SD" } : { code: 0, stderr: "" }));
    const wrapped = wrapCommand("echo hello", makePolicy(workspace, tmp, [hooks]), {
      backend: "win32-acl",
      jobobjectPath: join(scratch, "codepilot-jobobject.exe"),
    });
    // A carved-root grant without the deny is a supply-chain execution door:
    // running anyway would write-protect the workspace but leave hooks
    // plantable — refuse bare execution exactly like a grant failure.
    expect(wrapped.sandboxed).toBe(false);
    expect(wrapped.command).not.toBe("echo hello");
    expect(wrapped.command).toContain("denied");
    expect(wrapped.command).toContain("exit 126");
  });

  it("pairs a nested protected path with the deepest containing root's SID", () => {
    const calls: string[][] = [];
    setWinAclHelperRunnerForTests(recordingRunner(calls));
    const inner = join(workspace, "nested");
    const innerHooks = join(inner, ".git", "hooks");
    mkdirSync(innerHooks, { recursive: true });
    const policy = makePolicy(workspace, tmp, [innerHooks]);
    policy.writableRoots = [workspace, inner];
    const wrapped = wrapCommand("echo hello", policy, {
      backend: "win32-acl",
      jobobjectPath: join(scratch, "codepilot-jobobject.exe"),
    });
    expect(wrapped.sandboxed).toBe(true);
    const carves = calls.filter((c) => c[1] === "carve");
    expect(carves).toEqual([["acl", "carve", innerHooks, capabilitySidForPath(inner)]]);
  });
});

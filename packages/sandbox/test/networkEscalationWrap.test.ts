// Wrapper-level coverage for single-command raw-network escalation: the widened
// retry policy lifts only network enforcement for that one wrap; the default
// policy keeps network blocked and every backend keeps its filesystem jail.
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResolvedSandbox } from "@codepilot/contracts/sandbox.js";
import { setWinAclNetProvisionedForTests } from "@codepilot/sandbox/backend.js";
import { resolveSandbox } from "@codepilot/sandbox/policyResolve.js";
import { widenSandboxForDenial } from "@codepilot/sandbox/sandbox.js";
import { wrapCommand } from "@codepilot/sandbox/wrap.js";
import { afterEach, describe, expect, it } from "vitest";
import { resetWinAclGrantCache, setWinAclHelperRunnerForTests } from "../src/winAcl.js";

const cleanup: Array<() => void> = [];

afterEach(() => {
  setWinAclHelperRunnerForTests(null);
  setWinAclNetProvisionedForTests(null);
  resetWinAclGrantCache();
  for (const fn of cleanup.splice(0)) fn();
});

function makeCwd(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function rawWidened(cwd: string, network: "off" | "proxy" = "proxy") {
  const policy = resolveSandbox({ mode: "workspace-write", network }, cwd, {
    backend: "bwrap",
    slirpAvailable: true,
  });
  const live = { ...policy, proxyUrl: network === "proxy" ? "http://127.0.0.1:49999" : undefined };
  const widened = widenSandboxForDenial(live, "network", "1.1.1.1", { networkWidening: "host-network" });
  expect(widened).toBeDefined();
  return { live, widened: widened! };
}

describe("raw-network single-command escalation wrapping", () => {
  it("bwrap: default proxy policy stays in --unshare-net; widened retry gets host network but keeps binds", () => {
    const cwd = makeCwd("cp-raw-bwrap-");
    const { live, widened } = rawWidened(cwd);
    const opts = { backend: "bwrap" as const, slirpPath: null };

    const before = wrapCommand("ping -c 1 1.1.1.1", live, opts);
    expect(before.sandboxed).toBe(true);
    expect(before.backend).toBe("bwrap");
    expect(before.command).toContain("'--unshare-net'");

    const after = wrapCommand("ping -c 1 1.1.1.1", widened, opts);
    expect(after.sandboxed).toBe(true);
    expect(after.backend).toBe("bwrap");
    expect(after.command).not.toContain("'--unshare-net'");
    expect(after.command).not.toContain("HTTP_PROXY=");
    expect(after.command).toContain("'--bind'");
    expect(after.command).toContain(cwd);
    // The original session policy was never mutated.
    const again = wrapCommand("ping -c 1 1.1.1.1", live, opts);
    expect(again.command).toContain("'--unshare-net'");
  });

  it("wsl-bwrap: widened retry drops --unshare-net while filesystem binds remain", () => {
    const cwd = makeCwd("cp-raw-wsl-");
    const policy = resolveSandbox({ mode: "workspace-write", network: "off" }, cwd, {
      backend: "wsl-bwrap",
    });
    const live = policy;
    const widened = widenSandboxForDenial(live, "network", "1.1.1.1", { networkWidening: "host-network" })!;

    const before = wrapCommand("ping -c 1 1.1.1.1", live, { backend: "wsl-bwrap" });
    expect(before.sandboxed).toBe(true);
    expect(before.command).toContain("'--unshare-net'");

    const after = wrapCommand("ping -c 1 1.1.1.1", widened, { backend: "wsl-bwrap" });
    expect(after.sandboxed).toBe(true);
    expect(after.command).not.toContain("'--unshare-net'");
    expect(after.command).toContain("'--bind'");
    expect(after.command).toContain("--ro-bind");
  });

  it("seatbelt: widened retry removes the network deny while the write jail stays in the profile", () => {
    const cwd = makeCwd("cp-raw-seatbelt-");
    const { live, widened } = rawWidened(cwd);
    const opts = { backend: "seatbelt" as const };

    const before = wrapCommand("ping -c 1 1.1.1.1", live, opts);
    expect(before.sandboxed).toBe(true);
    expect(before.backend).toBe("seatbelt");
    expect(before.command).toContain("(deny network*)");
    expect(before.command).toContain("(allow network-outbound");
    expect(before.command).toContain("(deny file-write*)");

    const after = wrapCommand("ping -c 1 1.1.1.1", widened, opts);
    expect(after.sandboxed).toBe(true);
    expect(after.backend).toBe("seatbelt");
    expect(after.command).not.toContain("(deny network*)");
    expect(after.command).toContain("(deny file-write*)");
    expect(after.command).toContain("(allow file-write* (subpath");
    expect(after.command).toContain(JSON.stringify(cwd));
  });

  it("landlock: default proxy mode fails closed; widened retry runs with the filesystem jail armed", () => {
    const cwd = makeCwd("cp-raw-landlock-");
    const policy = resolveSandbox({ mode: "workspace-write", network: "proxy" }, cwd, {
      backend: "landlock",
    });
    const widened = widenSandboxForDenial(policy, "network", "1.1.1.1", { networkWidening: "host-network" })!;
    const opts = {
      backend: "landlock" as const,
      landlockPath: "/usr/bin/codepilot-landlock",
      setprivPath: "/usr/bin/setpriv",
    };

    const before = wrapCommand("ping -c 1 1.1.1.1", policy, opts);
    expect(before.sandboxed).toBe(false);
    expect(before.command).toContain("exit 126");
    expect(before.command).toContain("Landlock");

    const after = wrapCommand("ping -c 1 1.1.1.1", widened, opts);
    expect(after.sandboxed).toBe(true);
    expect(after.backend).toBe("landlock");
    expect(after.command).toContain("/usr/bin/setpriv");
    expect(after.command).toContain("'--rw'");
    expect(after.command).toContain(cwd);
  });

  it("win32-acl: default proxy uses run-net; widened retry uses run (host network) with grants retained", () => {
    const cwd = makeCwd("cp-raw-winacl-");
    const helperPath = join(tmpdir(), `cp-raw-helper-${process.pid}.exe`);
    resetWinAclGrantCache();
    setWinAclNetProvisionedForTests(true);
    setWinAclHelperRunnerForTests((_helper, args) => {
      if (args[1] === "grant" && !existsSync(args[2]!)) return { code: 1, stderr: "no such path" };
      return { code: 0, stderr: "" };
    });
    const workspace = join(cwd, "ws");
    const privateTmp = join(cwd, "tmp");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(privateTmp, { recursive: true });
    const policy = {
      mode: "workspace-write",
      writableRoots: [workspace],
      network: true,
      networkPolicy: { mode: "proxy", allow: [], allowPorts: [80, 443], denyLog: true },
      privateTmpDir: privateTmp,
      tmpWrite: "private",
      fallback: "deny",
      protectedSubpaths: [],
      controlPaths: [],
      scratchDir: workspace,
      proxyUrl: "http://127.0.0.1:48123",
    } as unknown as ResolvedSandbox;
    const live = policy;
    const widened = widenSandboxForDenial(live, "network", "1.1.1.1", { networkWidening: "host-network" })!;
    const opts = { backend: "win32-acl" as const, jobobjectPath: helperPath };

    const before = wrapCommand("ping -c 1 1.1.1.1", live, opts);
    expect(before.sandboxed).toBe(true);
    expect(before.shellArgs?.[0]).toBe("run-net");
    expect(before.shellArgs).toContain("--setenv");

    const after = wrapCommand("ping -c 1 1.1.1.1", widened, opts);
    expect(after.sandboxed).toBe(true);
    expect(after.shellArgs?.[0]).toBe("run");
    expect(after.shellArgs).toContain("--sid");
    expect(after.shellArgs).not.toContain("--setenv");
  });

  it("does not widen when the jail is already off or network is already full", () => {
    const cwd = makeCwd("cp-raw-noop-");
    const full = resolveSandbox({ mode: "workspace-write", network: "full" }, cwd, { backend: "bwrap" });
    expect(widenSandboxForDenial(full, "network", "1.1.1.1", { networkWidening: "host-network" })).toBeUndefined();
    const off = resolveSandbox({ mode: "off", network: "full" }, cwd, { backend: "bwrap" });
    expect(widenSandboxForDenial(off, "network", "1.1.1.1", { networkWidening: "host-network" })).toBeUndefined();
  });
});

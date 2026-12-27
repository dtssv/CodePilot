// Orchestration-layer tests for the win32-acl backend. The capability-SID
// derivation is pure and platform-independent; the helper-invocation layer is
// exercised against an in-process implementation of the helper CLI contract
// (injected through the runner seam), so the orchestration logic is covered
// cross-platform. Real confinement enforcement — the restricted token denying
// writes outside granted roots — is verified against the compiled helper
// binary on Windows hosts.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  capabilitySidForPath,
  ensureWinAclGrant,
  verifyWinAclGrant,
  revokeWinAclGrant,
  resetWinAclGrantCache,
  probeWinAclConfinedSpawn,
  resetWinAclProbeCache,
  setWinAclHelperRunnerForTests,
} from "../src/winAcl.js";

describe("capabilitySidForPath", () => {
  it("is deterministic for the same path", () => {
    expect(capabilitySidForPath("C:\\Work\\Repo")).toBe(capabilitySidForPath("C:\\Work\\Repo"));
  });

  it("normalizes case, forward slashes, and trailing separators", () => {
    const base = capabilitySidForPath("C:\\Work\\Repo");
    expect(capabilitySidForPath("c:\\work\\repo")).toBe(base);
    expect(capabilitySidForPath("C:/Work/Repo")).toBe(base);
    expect(capabilitySidForPath("C:\\Work\\Repo\\")).toBe(base);
  });

  it("uses the NT-authority domain-SID shape CreateRestrictedToken accepts", () => {
    const sid = capabilitySidForPath("C:\\some\\path");
    // The app-package authority space (S-1-15-*) is empirically rejected by
    // CreateRestrictedToken; the domain shape is what token construction
    // accepts for synthetic principals.
    const match = /^S-1-5-21-(\d+)-(\d+)-(\d+)-(\d+)$/.exec(sid);
    expect(match, `sid ${sid} must match the accepted shape`).toBeTruthy();
    for (let i = 1; i <= 4; i++) {
      const v = Number(match![i]);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(0xffffffff);
    }
  });

  it("derives distinct SIDs for distinct paths", () => {
    expect(capabilitySidForPath("C:\\a")).not.toBe(capabilitySidForPath("C:\\b"));
  });
});

// --- in-process implementation of the helper CLI contract -------------------

interface FakeState {
  grants: Set<string>;
  runFails: boolean;
  calls: string[][];
}

function fakeHelperRunner(state: FakeState) {
  return (_helper: string, args: string[]): { code: number; stderr: string } => {
    state.calls.push(args);
    if (args[0] === "acl") {
      const [op, path, sid] = args.slice(1);
      const key = `${path}|${sid}`;
      if (op === "grant") {
        if (!existsSync(path)) return { code: 1, stderr: "no such path" };
        state.grants.add(key);
        return { code: 0, stderr: "" };
      }
      if (op === "revoke") {
        state.grants.delete(key);
        return { code: 0, stderr: "" };
      }
      if (op === "verify") {
        return state.grants.has(key) ? { code: 0, stderr: "" } : { code: 3, stderr: "" };
      }
      return { code: 2, stderr: "unknown op" };
    }
    if (args[0] === "run") {
      if (state.runFails) return { code: 1, stderr: "token construction failed" };
      return { code: 0, stderr: "" };
    }
    return { code: 2, stderr: "unknown subcommand" };
  };
}

describe("winAcl grant orchestration against the helper contract", () => {
  let state: FakeState;
  let scratch: string;
  const scratches: string[] = [];

  beforeEach(() => {
    state = { grants: new Set(), runFails: false, calls: [] };
    setWinAclHelperRunnerForTests(fakeHelperRunner(state));
    resetWinAclGrantCache();
    resetWinAclProbeCache();
    scratch = mkdtempSync(join(tmpdir(), "cp-winacl-test-"));
    scratches.push(scratch);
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

  it("grant → verify present → revoke → verify absent", () => {
    const target = join(scratch, "target");
    mkdirSync(target);
    const helper = "helper.exe";
    expect(verifyWinAclGrant(helper, target)).toBe(false);
    const grant = ensureWinAclGrant(helper, target);
    expect(grant.ok).toBe(true);
    expect(grant.sid).toBe(capabilitySidForPath(target));
    expect(verifyWinAclGrant(helper, target)).toBe(true);
    const revoke = revokeWinAclGrant(helper, target);
    expect(revoke.ok).toBe(true);
    expect(verifyWinAclGrant(helper, target)).toBe(false);
  });

  it("fails cleanly for a nonexistent target path without invoking the helper", () => {
    const missing = join(scratch, "does-not-exist");
    const callsBefore = state.calls.length;
    const grant = ensureWinAclGrant("helper.exe", missing);
    expect(grant.ok).toBe(false);
    expect(grant.error).toContain("does not exist");
    expect(state.calls.length).toBe(callsBefore);
  });

  it("caches the grant outcome in-process (second call performs no helper round-trip)", () => {
    const target = join(scratch, "target");
    mkdirSync(target);
    const first = ensureWinAclGrant("helper.exe", target);
    expect(first.ok).toBe(true);
    const callsAfterFirst = state.calls.length;
    const second = ensureWinAclGrant("helper.exe", target);
    expect(second.ok).toBe(true);
    expect(second.sid).toBe(first.sid);
    expect(state.calls.length).toBe(callsAfterFirst);
  });

  it("reports helper grant failures with stderr detail", () => {
    // A path that exists on disk but whose grant the helper refuses: simulate
    // by pre-poisoning the runner to fail grants for a sentinel path.
    const target = join(scratch, "target");
    mkdirSync(target);
    setWinAclHelperRunnerForTests((helper, args) => {
      if (args[0] === "acl" && args[1] === "grant") return { code: 1, stderr: "access denied writing SD" };
      return fakeHelperRunner(state)(helper, args);
    });
    resetWinAclGrantCache();
    const grant = ensureWinAclGrant("helper.exe", target);
    expect(grant.ok).toBe(false);
    expect(grant.error).toContain("access denied writing SD");
  });

  it("probe passes when the confined spawn exits zero", () => {
    expect(probeWinAclConfinedSpawn("helper.exe")).toBe(true);
    expect(state.calls.some((c) => c[0] === "run")).toBe(true);
  });

  it("probe fails when restricted-token construction fails", () => {
    state.runFails = true;
    expect(probeWinAclConfinedSpawn("helper.exe")).toBe(false);
  });

  it("probe result is cached per process", () => {
    expect(probeWinAclConfinedSpawn("helper.exe")).toBe(true);
    const callsAfterFirst = state.calls.length;
    expect(probeWinAclConfinedSpawn("helper.exe")).toBe(true);
    expect(state.calls.length).toBe(callsAfterFirst);
  });
});

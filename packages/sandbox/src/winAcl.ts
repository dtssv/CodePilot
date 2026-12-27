// win32-acl backend orchestration: capability-SID derivation and ACL grant
// lifecycle for the restricted-token confinement model enforced by the
// codepilot-jobobject helper (helpers/jobobject). The model, verified
// end-to-end on real Windows:
//
//   - each writable target gets a stable, path-hash-derived capability SID
//     and a write-grant ACE (plus a Low mandatory label with no-write-up) on
//     the host filesystem;
//   - commands run under a restricted token whose only write-capable
//     identities are those capability SIDs — everything else on the host
//     denies writes (and most credential reads) by DACL;
//   - the helper binds the process tree into a job object so lifetime tracks
//     the launcher.
//
// Grants on writable roots are STANDING: the ACE is identical across sessions
// (same path → same SID), so re-granting is an exact-entry no-op inside the
// helper, and there is nothing session-scoped to revoke. Session private-temp
// grants die with the temp directory itself — the ACE travels with the object,
// so deleting the directory is the revocation.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

/** Derive the stable capability SID for a writable target path. The SID must
 * be a pure function of the path so that independent sessions re-derive the
 * same identity and the standing ACE on the host object stays a singleton.
 * Layout: S-1-5-21-<three uint32s>-<one uint32>, hash-derived — the NT-authority
 * domain-SID shape. The app-package authority space (S-1-15-*) was the first
 * choice and is empirically rejected by CreateRestrictedToken regardless of
 * subauthority count, while domain-shaped synthetic SIDs are accepted; 128
 * hash bits of identity make collision with any real principal cryptographically
 * negligible. */
export function capabilitySidForPath(path: string): string {
  const normalized = path.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  const digest = createHash("sha256").update(normalized, "utf8").digest();
  const a = digest.readUInt32BE(0);
  const b = digest.readUInt32BE(4);
  const c = digest.readUInt32BE(8);
  const rid = digest.readUInt32BE(12);
  return `S-1-5-21-${a}-${b}-${c}-${rid}`;
}

export interface WinAclGrantResult {
  ok: boolean;
  sid: string;
  /** Populated when ok=false — stderr or the exception message. */
  error?: string | undefined;
}

// In-process cache: the first wrap for a given helper+path spawns the helper
// once; later wraps in the same process reuse the result. The helper itself
// is idempotent across processes (exact-entry skip), so the cache only needs
// process scope.
const grantCache = new Map<string, WinAclGrantResult>();

export interface HelperRunResult {
  code: number;
  stderr: string;
}
export type WinAclHelperRunner = (helper: string, args: string[]) => HelperRunResult;

function execFileRunner(helper: string, args: string[]): HelperRunResult {
  try {
    execFileSync(helper, args, {
      encoding: "utf8",
      stdio: ["ignore", "ignore", "pipe"],
    });
    return { code: 0, stderr: "" };
  } catch (err) {
    const e = err as {
      status?: number | undefined;
      stderr?: string | Buffer | undefined;
      message?: string | undefined;
    };
    const stderr = typeof e.stderr === "string" ? e.stderr : (e.stderr?.toString() ?? e.message ?? "unknown");
    return { code: typeof e.status === "number" ? e.status : 1, stderr };
  }
}

// The subprocess invocation is behind an injectable seam: an executable
// implementing the helper contract cannot be portably fabricated inside a
// test (Windows refuses .cmd shims under execFile since the batch-injection
// hardening), so tests substitute an in-process implementation. The real
// execFile path is covered by the integration verification against the
// compiled helper binary.
let helperRunner: WinAclHelperRunner = execFileRunner;

/** Test seam: substitute the helper invocation. Pass null to restore the
 * real subprocess runner. */
export function setWinAclHelperRunnerForTests(runner: WinAclHelperRunner | null): void {
  helperRunner = runner ?? execFileRunner;
}

function runHelper(helper: string, args: string[]): HelperRunResult {
  return helperRunner(helper, args);
}

/** Ensure the write-grant ACE for `path` exists on the host object. Idempotent
 * across processes and exact-entry-skipping inside the helper. The path must
 * exist — GetNamedSecurityInfo has no object to open otherwise; callers skip
 * or create the path first. */
export function ensureWinAclGrant(helper: string, path: string): WinAclGrantResult {
  const sid = capabilitySidForPath(path);
  const key = `${helper}|${path}`;
  const cached = grantCache.get(key);
  if (cached) return cached;
  let result: WinAclGrantResult;
  if (!existsSync(path)) {
    result = { ok: false, sid, error: `path does not exist: ${path}` };
  } else {
    const run = runHelper(helper, ["acl", "grant", path, sid]);
    result =
      run.code === 0
        ? { ok: true, sid }
        : {
            ok: false,
            sid,
            error: run.stderr.trim() || `acl grant exited ${run.code}`,
          };
  }
  // Negative results are cached too — a failing grant retried per command
  // would multiply process spawns without changing the host state. The cache
  // is process-scoped, so a fixed ACL state is picked up by the next process.
  grantCache.set(key, result);
  return result;
}

/** Ensure the deny-write ACE carving `path` out of the write capability
 * `sid` carries. Inside a writable root every object inherits the root's
 * grant — including protected metadata like `.git/hooks`, where a writable
 * hook is a supply-chain execution door (the host's later git run executes
 * it outside the jail). The deny names the root's capability SID, so it
 * confines only restricted-token processes; the host user's own writes are
 * unaffected, and the carve rides the same standing-ACE lifecycle as the
 * grant. Paths absent on disk skip — matching the POSIX backends, whose
 * object-bound carve (bwrap --ro) has the same threshold. */
export function ensureWinAclCarve(helper: string, path: string, sid: string): WinAclGrantResult {
  const key = `${helper}|carve|${path}|${sid}`;
  const cached = grantCache.get(key);
  if (cached) return cached;
  let result: WinAclGrantResult;
  if (!existsSync(path)) {
    result = { ok: false, sid, error: `path does not exist: ${path}` };
  } else {
    const run = runHelper(helper, ["acl", "carve", path, sid]);
    result =
      run.code === 0
        ? { ok: true, sid }
        : {
            ok: false,
            sid,
            error: run.stderr.trim() || `acl carve exited ${run.code}`,
          };
  }
  grantCache.set(key, result);
  return result;
}

/** Revoke the write-grant ACE for `path`. Used by tests and explicit cleanup;
 * normal session teardown does not revoke (standing-grant lifecycle — see the
 * module header). */
export function revokeWinAclGrant(helper: string, path: string): WinAclGrantResult {
  const sid = capabilitySidForPath(path);
  grantCache.delete(`${helper}|${path}`);
  const run = runHelper(helper, ["acl", "revoke", path, sid]);
  return run.code === 0
    ? { ok: true, sid }
    : {
        ok: false,
        sid,
        error: run.stderr.trim() || `acl revoke exited ${run.code}`,
      };
}

/** Verify the write-grant ACE for `path` is present. Test seam. */
export function verifyWinAclGrant(helper: string, path: string): boolean {
  const sid = capabilitySidForPath(path);
  const run = runHelper(helper, ["acl", "verify", path, sid]);
  return run.code === 0;
}

/** Test seam: drop the process-scope grant cache. */
export function resetWinAclGrantCache(): void {
  grantCache.clear();
}

/** Probe whether confined execution actually works on this host — restricted
 * token construction is the failure-prone part (logon-SID discovery, low-IL
 * token manipulation privileges), and a backend that cannot spawn must not be
 * advertised. One confined echo per process; cached. */
let probeCache: boolean | null = null;
export function probeWinAclConfinedSpawn(helper: string): boolean {
  if (probeCache !== null) return probeCache;
  const dummySid = capabilitySidForPath("C:\\codepilot-probe\\nonexistent");
  const run = runHelper(helper, ["run", "--sid", dummySid, "--", "echo cp-winacl-probe"]);
  probeCache = run.code === 0;
  return probeCache;
}

/** Test seam: drop the probe cache. */
export function resetWinAclProbeCache(): void {
  probeCache = null;
}

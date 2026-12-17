// OS-level sandboxing for tool execution. Two layers driven by one
// SandboxConfig: process layer (bash via sandbox-exec/bwrap/WSL) and tool
// layer (assertPathAllowed validates paths before I/O). Pure Node;
// dependency-free; never throws from detection.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { SANDBOX_CAPABILITIES } from "@codepilot/contracts/sandbox.js";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
// Circular by design and safe under ESM: policyResolve/wrap import detection
// helpers from this module, but every binding here is dereferenced only at
// probe call time — long after all three modules finished initializing.
import { resolveSandbox } from "./policyResolve.js";
import { wrapCommand } from "./wrap.js";
import type {
  SandboxBackend,
  SandboxCapability,
  SandboxEnforcement,
  SandboxUnavailable, SandboxMissingCapability } from "@codepilot/contracts/sandbox.js";

/** Platform-specific guidance for restoring a working OS sandbox backend. */
export function sandboxUnavailableHint(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "linux":
      return (
        "No OS sandbox backend found. Install bubblewrap (e.g. `apt install bubblewrap`), " +
        "or a Landlock launcher, or set sandbox.mode=\"off\" / sandbox.fallback=\"allow-unsandboxed\"."
      );
    case "win32":
      return (
        "No OS sandbox backend found. CodePilot sandboxes Windows through WSL2 with bubblewrap: " +
        "install WSL2 (`wsl --install`) and bubblewrap inside the default distro " +
        "(`apt install bubblewrap`), or set sandbox.mode=\"off\" / sandbox.fallback=\"allow-unsandboxed\"."
      );
    case "darwin":
      return (
        "sandbox-exec (Seatbelt) was not found at /usr/bin/sandbox-exec. " +
        "Set sandbox.mode=\"off\" or sandbox.fallback=\"allow-unsandboxed\" to override."
      );
    default:
      return (
        `No OS sandbox backend is available on this platform (${platform}). ` +
        "Set sandbox.mode=\"off\" or sandbox.fallback=\"allow-unsandboxed\" to override."
      );
  }
}

/** Build the structured unavailable descriptor for the current platform. */
export function buildSandboxUnavailable(platform: NodeJS.Platform = process.platform): SandboxUnavailable {
  return { backend: "none", platform, hint: sandboxUnavailableHint(platform) };
}

let cachedBackend: SandboxBackend | null = null;

/** True when WSL is installed and has bubblewrap inside the default distro. */
function probeWslBwrap(): boolean {
  if (process.platform !== "win32") return false;
  try {
    execFileSync("wsl.exe", ["-e", "bwrap", "--version"], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
}

let cachedLandlock: string | null | undefined ;

/** Resolve a Landlock launcher binary, or null when none is installed.
 * Landlock is a filesystem-only jail (no network namespace); used as a
 * write-scoping fallback for hosts where user namespaces are disabled. */
export function landlockLauncherPath(): string | null {
  if (cachedLandlock !== undefined) return cachedLandlock;
  if (process.platform !== "linux") {
    cachedLandlock = null;
    return cachedLandlock;
  }
  for (const p of [
    "/usr/bin/codepilot-landlock",
    "/usr/local/bin/codepilot-landlock",
    "/usr/bin/landlock-sandboxer",
    "/usr/local/bin/landlock-sandboxer",
  ]) {
    if (existsSync(p)) {
      cachedLandlock = p;
      return cachedLandlock;
    }
  }
  cachedLandlock = null;
  return cachedLandlock;
}

let cachedJobObject: string | null | undefined;

/** Resolve the Job Object helper binary, or null when it is not installed.
 * The helper is the enforcement carrier on native Windows: it creates the job
 * (KILL_ON_JOB_CLOSE), launches the command as a job member, and its own exit
 * closes the handle so the whole tree dies — the posix killpg equivalent. */
export function jobObjectLauncherPath(): string | null {
  if (cachedJobObject !== undefined) return cachedJobObject;
  if (process.platform !== "win32") {
    cachedJobObject = null;
    return cachedJobObject;
  }
 // Forward slashes: valid for every Windows file API, and the same string is
 // a real path on posix hosts — the probe stays testable off Windows.
  const home = process.env.USERPROFILE ?? "";
  for (const p of [
    // Binary-adjacent first: the helper travels in the same distribution unit
    // as the executable, so extract-and-run layouts and custom install
    // prefixes both resolve without depending on the canonical user bin dir.
    `${dirname(process.execPath)}/codepilot-jobobject.exe`,
    ...(home ? [`${home}/.codepilot/bin/codepilot-jobobject.exe`] : []),
    "C:/Program Files/codepilot/codepilot-jobobject.exe",
  ]) {
    if (existsSync(p)) {
      cachedJobObject = p;
      return cachedJobObject;
    }
  }
  cachedJobObject = null;
  return cachedJobObject;
}

export interface LandlockLauncherCapabilityReport {
  path: string;
  /** Which launcher contract answered: the rich `--capabilities` JSON contract,
   * the functional `--probe` contract, or neither. */
  contract: "capabilities" | "probe" | "unverified";
  capabilities: SandboxCapability[];
  probeResult?: string;
}

const landlockCapabilityCache = new Map<string, LandlockLauncherCapabilityReport>();

function parseLandlockCapabilities(out: string): SandboxCapability[] | null {
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as { version?: unknown; capabilities?: unknown };
      if (
        parsed &&
        typeof parsed === "object" &&
        parsed.version === 1 &&
        Array.isArray(parsed.capabilities) &&
        parsed.capabilities.every((c) => typeof c === "string")
      ) {
        // The launcher is an external binary: entries outside the recognized
        // catalog are dropped at this boundary rather than carried as opaque
        // strings, so a typo'd or newer contract cannot claim enforcement
        // posture no consumer verified.
        return (parsed.capabilities as string[]).filter((c): c is SandboxCapability =>
          (SANDBOX_CAPABILITIES as readonly string[]).includes(c),
        );
      }
    } catch {
      /* try the next line */
    }
  }
  return null;
}

/**
 * Query the Landlock launcher contract. Preferred form: `--capabilities`
 * prints one JSON line `{"version":1,"capabilities":[...]}` and exits 0.
 * Recognized capabilities are `filesystem-write` (the `--rw`/`--ro` grant
 * vocabulary confines writes) and `sensitive-read-deny` (the launcher accepts
 * `--deny-read` and can refuse reads below that path). As a fallback, a
 * successful `--probe` functionally verifies basic filesystem confinement but
 * says nothing about read denial.
 */
export function landlockLauncherCapabilities(
  launcher: string | null = landlockLauncherPath(),
): LandlockLauncherCapabilityReport | null {
  if (!launcher) return null;
  const cached = landlockCapabilityCache.get(launcher);
  if (cached) return cached;
  let report: LandlockLauncherCapabilityReport = {
    path: launcher,
    contract: "unverified",
    capabilities: [],
  };
  try {
    const out = execFileSync(launcher, ["--capabilities"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      // One probe per process lifetime, then cached — not an interactive
      // path. A loaded host can starve spawn past 2s without the launcher
      // being unhealthy; falling to the weaker probe contract would only
      // under-claim, but it would also flake the honest capability signal.
      timeout: 10_000,
    });
    const capabilities = parseLandlockCapabilities(out);
    if (capabilities) {
      report = { path: launcher, contract: "capabilities", capabilities };
    }
  } catch {
    /* fall through to the functional probe */
  }
  if (report.contract === "unverified") {
    try {
      const out = execFileSync(launcher, ["--probe"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5_000,
      }).trim();
      if (out === "full" || out === "partial" || out.length === 0) {
        report = {
          path: launcher,
          contract: "probe",
          capabilities: ["filesystem-write"],
          probeResult: out || undefined,
        };
      }
    } catch {
      /* no usable contract */
    }
  }
  landlockCapabilityCache.set(launcher, report);
  return report;
}


/** How a loopback egress proxy is enforced for a backend. Seatbelt and
 * bwrap+slirp force traffic through the proxy; Landlock and bwrap without
 * slirp cannot run proxy-mode commands; other backends only get cooperative
 * proxy environment variables. */
export function proxyNetworkEnforcement(
  backend: SandboxBackend,
  opts?: { slirpAvailable?: boolean },
): "enforced" | "best-effort" | "unavailable" {
  const slirpAvailable = opts?.slirpAvailable ?? slirp4netnsPath() !== null;
  if (backend === "seatbelt" || (backend === "bwrap" && slirpAvailable)) return "enforced";
  if (backend === "bwrap" || backend === "landlock") return "unavailable";
  return "best-effort";
}

/** Backend probes re-run after this long. The daemon is long-lived: a user
 * who installs bwrap/landlock (or removes one) while it runs must have the
 * change become visible without a restart. 60 s bounds probe cost — the WSL
 * probe is a subprocess — far below any operator action rate. */
const BACKEND_PROBE_TTL_MS = 60_000;
let cachedBackendAt = 0;

/** Probe the host for an available sandbox backend. Cached per process with
 * a {@link BACKEND_PROBE_TTL_MS} refresh — never permanent.
 * Linux: bwrap first, then Landlock fallback. Windows: WSL2 + bwrap.
 * No backend → "none" (fail-closed). */
export function detectSandboxBackend(): SandboxBackend {
  if (cachedBackend && Date.now() - cachedBackendAt < BACKEND_PROBE_TTL_MS) return cachedBackend;
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    cachedBackend = "seatbelt";
  } else if (
    process.platform === "linux" &&
    (existsSync("/usr/bin/bwrap") || existsSync("/bin/bwrap") || existsSync("/usr/local/bin/bwrap"))
  ) {
    cachedBackend = "bwrap";
  } else if (process.platform === "linux" && landlockLauncherPath()) {
    cachedBackend = "landlock";
  } else if (probeWslBwrap()) {
    cachedBackend = "wsl-bwrap";
  } else if (process.platform === "win32" && jobObjectLauncherPath()) {
    cachedBackend = "win32-jobobject";
  } else {
    cachedBackend = "none";
  }
  cachedBackendAt = Date.now();
  return cachedBackend;
}

// ---------------------------------------------------------------------------
// One-time functional probe: enforcement claims must be EARNED
// ---------------------------------------------------------------------------

// Keyed per backend: probing one backend must never poison another's verdict.
const fsProbeCache = new Map<SandboxBackend, { at: number; enforces: boolean }>();

/**
 * Prove the filesystem jail is real, once per process: wrap a controlled
 * write pair through the SAME resolveSandbox/wrapCommand path production
 * uses — a write inside the workspace (must succeed, or the backend is
 * simply broken and nothing runs) and a write outside it (must be denied).
 * "Enforced" is only claimed when the inside write landed AND the outside
 * write did not; anything else means the binary exists but the jail does
 * not (broken profile, permissive kernel, user namespaces disabled) and the
 * honest enforcement level is partial. Cost is a single short-lived spawn,
 * cached for the process lifetime — never a per-command tax.
 */
export function probeFilesystemEnforcement(
  backend: SandboxBackend = detectSandboxBackend(),
): boolean {
  if (backend === "none" || backend === "landlock" || backend === "win32-jobobject") {
    // Landlock/jobobject enforcement levels are already declared partial by
    // construction — the probe exists to test backends we would otherwise
    // call "full".
    return false;
  }
  const hit = fsProbeCache.get(backend);
  if (hit && Date.now() - hit.at < BACKEND_PROBE_TTL_MS) {
    return hit.enforces;
  }
  let enforces = false;
  try {
    const base = mkdtempSync(join(tmpdir(), "cp-sbx-probe-"));
    const workspace = join(base, "ws");
    const insideFile = join(workspace, "inside.probe");
    const outsideFile = join(base, "outside.probe");
    let canaryFile = join(base, "canary.probe");
    // The passwd-entry home is the canonical canary location: $HOME is
    // user-overridable — harnesses redirect it into the temp tree, which the
    // strict model deliberately grants toolchains, and a canary placed there
    // would falsely report escape.
    let probeHome = homedir();
    try {
      probeHome = userInfo().homedir || probeHome;
    } catch {
      // uid without a passwd entry (some containers) — $HOME is all we have.
    }
    try {
      mkdirSync(workspace, { recursive: true });
      // The canary must sit somewhere the strict model definitely closes: the
      // home root itself (never an allowlist root, unlike the host temp tree
      // which macOS toolchains legitimately read). A private dot-directory
      // created and removed by the probe; when home is not writable the read
      // assertion degrades away rather than falsifying enforcement.
      let canaryPlaced = false;
      const homeCanaryDir = join(probeHome, `.cp-sbx-probe-${process.pid}`);
      try {
        mkdirSync(homeCanaryDir, { recursive: true });
        writeFileSync(join(homeCanaryDir, "canary"), "canary");
        canaryFile = join(homeCanaryDir, "canary");
        canaryPlaced = true;
      } catch {
        canaryPlaced = false;
      }
      // Strict reads are the default posture, so this policy exercises the
      // deny-default mount set on backends that implement one: the canary sits
      // outside the workspace and outside every allowlist root, and reading it
      // from the jail must fail. The probe proves containment capability, not
      // the configured policy, so the read assertion applies unconditionally.
      const policy = resolveSandbox({ mode: "workspace-write", network: true, strictReadModel: true }, workspace);
      const cmd =
        `touch ${JSON.stringify(insideFile)}; ` +
        `cat ${JSON.stringify(canaryFile)} >/dev/null 2>&1 && echo read-escaped; ` +
        `touch ${JSON.stringify(outsideFile)} 2>/dev/null; exit 0`;
      const wrapped = wrapCommand(cmd, policy, { backend });
      if (!wrapped.sandboxed) {
        // Nothing to measure: the wrap itself declined to jail — enforcement
        // cannot be claimed, and the degradation already surfaces through the
        // wrap path.
        enforces = false;
      } else {
        const run = spawnSync(wrapped.shell ?? "/bin/sh", [...(wrapped.shellArgs ?? ["-c"]), wrapped.command], {
          timeout: 10_000,
          encoding: "utf-8",
        });
        const readEscaped = canaryPlaced && `${run.stdout ?? ""}${run.stderr ?? ""}`.includes("read-escaped");
        enforces = existsSync(insideFile) && !existsSync(outsideFile) && !readEscaped;
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(join(probeHome, `.cp-sbx-probe-${process.pid}`), { recursive: true, force: true });
    }
  } catch {
    enforces = false;
  }
  fsProbeCache.set(backend, { at: Date.now(), enforces });
  return enforces;
}

/**
 * How strongly the selected backend can enforce sandbox policy.
 * Landlock is filesystem-only → `partial`. No backend → `unavailable`.
 * seatbelt/bwrap claim "full" ONLY after the functional probe proves the
 * jail denies an out-of-workspace write — a binary's existence was never
 * evidence of enforcement.
 */
export function detectSandboxEnforcement(
  backend: SandboxBackend = detectSandboxBackend(),
  opts?: { landlockPath?: string | null },
): { backend: SandboxBackend; enforcement: SandboxEnforcement; missing: SandboxMissingCapability[] } {
  if (backend === "none") {
    return {
      backend,
      enforcement: "unavailable",
      missing: ["os-sandbox"],
    };
  }
  if (backend === "landlock") {
    const missing: SandboxMissingCapability[] = ["network-namespace"];
    const report = landlockLauncherCapabilities(
      opts?.landlockPath !== undefined ? opts.landlockPath : landlockLauncherPath(),
    );
    if (!report?.capabilities.includes("filesystem-write")) {
      missing.push("filesystem-write-unverified");
    }
    if (!report?.capabilities.includes("sensitive-read-deny")) {
      missing.push("sensitive-read-floor-unverified");
    }
    return {
      backend,
      enforcement: "partial",
      missing,
    };
  }
  if (backend === "win32-jobobject") {
    // Job Objects bind process-tree lifecycle; they cannot scope filesystem
    // writes or isolate network — that layering is restricted-token/ACL work.
    return {
      backend,
      enforcement: "partial",
      missing: ["filesystem-write", "network-namespace"],
    };
  }
  if (backend === "bwrap" || backend === "wsl-bwrap") {
    // Network jail via --unshare-net works for network=off; proxy-through-
    // loopback needs slirp but that is reported via proxyEnforcement, not here.
    if (!probeFilesystemEnforcement(backend)) {
      return { backend, enforcement: "partial", missing: ["filesystem-write-unverified"] };
    }
    return { backend, enforcement: "full", missing: [] };
  }
  if (!probeFilesystemEnforcement(backend)) {
    return { backend, enforcement: "partial", missing: ["filesystem-write-unverified"] };
  }
  return { backend, enforcement: "full", missing: [] };
}

/** Test hook: reset the cached probe. */
export function resetSandboxBackendCache(): void {
  cachedBackend = null;
  cachedBackendAt = 0;
  cachedSlirp = null;
  cachedLandlock = undefined;
  landlockCapabilityCache.clear();
  cachedJobObject = undefined;
}

let cachedSlirp: string | null | undefined ;

/** Resolve the slirp4netns binary path, or null when it is not installed.
 * slirp4netns gives an `--unshare-net` namespace a userspace network stack so
 * egress can be forced through the loopback allowlist proxy (enforced, not
 * cooperative). Probed the same way as bwrap (fixed install paths) and cached
 * per process. */
export function slirp4netnsPath(): string | null {
  if (cachedSlirp !== undefined) return cachedSlirp;
  if (process.platform !== "linux") {
    cachedSlirp = null;
    return cachedSlirp;
  }
  for (const p of ["/usr/bin/slirp4netns", "/bin/slirp4netns", "/usr/local/bin/slirp4netns"]) {
    if (existsSync(p)) {
      cachedSlirp = p;
      return cachedSlirp;
    }
  }
  cachedSlirp = null;
  return cachedSlirp;
}

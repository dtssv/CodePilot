// OS-level sandboxing for tool execution. Two layers driven by one
// SandboxConfig: process layer (bash via sandbox-exec/bwrap/WSL) and tool
// layer (assertPathAllowed validates paths before I/O). Pure Node;
// dependency-free; never throws from detection.

import { execFile, execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { SandboxBackend, SandboxCapability, SandboxEnforcement, SandboxMissingCapability, SandboxUnavailable } from "@codepilot/contracts/sandbox.js";
import { SANDBOX_CAPABILITIES } from "@codepilot/contracts/sandbox.js";
import { embeddedJobObjectPath } from "./jobObjectEmbed.js";
// Circular by design and safe under ESM: policyResolve/wrap import detection
// helpers from this module, but every binding here is dereferenced only at
// probe call time — long after all three modules finished initializing.
import { resolveSandbox } from "./policyResolve.js";
import { probeWinAclConfinedSpawn } from "./winAcl.js";
import { winPathToWsl, wrapCommand } from "./wrap.js";

/** Platform-specific guidance for restoring a working OS sandbox backend. */
export function sandboxUnavailableHint(platform: NodeJS.Platform = process.platform): string {
  switch (platform) {
    case "linux":
      return (
        "No OS sandbox backend found. Install bubblewrap (e.g. `apt install bubblewrap`), " +
        'or a Landlock launcher, or set sandbox.mode="off" / sandbox.fallback="allow-unsandboxed".'
      );
    case "win32":
      return (
        "No OS sandbox backend found. CodePilot sandboxes Windows through WSL2 with bubblewrap " +
        "(`wsl --install`, then `apt install bubblewrap` in the default distro) or the native " +
        "restricted-token helper (codepilot-jobobject.exe); alternatively set " +
        'sandbox.mode="off" / sandbox.fallback="allow-unsandboxed".'
      );
    case "darwin":
      return "sandbox-exec (Seatbelt) was not found at /usr/bin/sandbox-exec. " + 'Set sandbox.mode="off" or sandbox.fallback="allow-unsandboxed" to override.';
    default:
      return `No OS sandbox backend is available on this platform (${platform}). Set sandbox.mode="off" or sandbox.fallback="allow-unsandboxed" to override.`;
  }
}

/** Build the structured unavailable descriptor for the current platform. */
export function buildSandboxUnavailable(platform: NodeJS.Platform = process.platform): SandboxUnavailable {
  return { backend: "none", platform, hint: sandboxUnavailableHint(platform) };
}

let cachedBackend: SandboxBackend | null = null;
let cachedBackendExpiresAt = 0;

// Backend detection on Windows can involve multiple WSL round-trips (several
// seconds on a cold utility VM). Persist the expensive verdict across process
// restarts so opening the app / requesting config does not pay it every time.
// Tests remain hermetic (no disk cache) and cheap per-process probes stay
// authoritative through their own short-lived cache.
const PROBE_CACHE_VERSION = 1;
const PERSISTED_POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PERSISTED_NET_POSITIVE_TTL_MS = 5 * 60 * 1000;
const PERSISTED_NEGATIVE_TTL_MS = 60_000;
const SANDBOX_BACKENDS: readonly SandboxBackend[] = ["seatbelt", "bwrap", "landlock", "wsl-bwrap", "win32-acl", "win32-jobobject", "none"];

interface PersistedSandboxProbe {
  v: number;
  platform: string;
  backend?: { value: SandboxBackend; at: number };
  fs?: Record<string, { at: number; enforces: boolean }>;
  net?: { at: number; ok: boolean };
}

let persistedProbe: PersistedSandboxProbe | null | undefined;

function probeCachePath(): string | null {
  if (process.platform !== "win32" || process.env.VITEST) return null;
  const home = process.env.CODEPILOT_HOME?.trim() || homedir();
  if (!home) return null;
  return join(home, ".codepilot", "sandbox-probe.json");
}

function readPersistedProbe(): PersistedSandboxProbe | null {
  if (persistedProbe !== undefined) return persistedProbe;
  persistedProbe = null;
  const file = probeCachePath();
  if (!file) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as {
      v?: unknown;
      platform?: unknown;
      backend?: { value?: unknown; at?: unknown };
      fs?: Record<string, { at?: unknown; enforces?: unknown }>;
      net?: { at?: unknown; ok?: unknown };
    };
    if (!raw || raw.v !== PROBE_CACHE_VERSION || raw.platform !== process.platform) return null;
    const clean: PersistedSandboxProbe = { v: PROBE_CACHE_VERSION, platform: process.platform };
    if (
      raw.backend &&
      typeof raw.backend.at === "number" &&
      Number.isFinite(raw.backend.at) &&
      typeof raw.backend.value === "string" &&
      (SANDBOX_BACKENDS as readonly string[]).includes(raw.backend.value)
    ) {
      clean.backend = { value: raw.backend.value as SandboxBackend, at: raw.backend.at };
    }
    if (raw.fs && typeof raw.fs === "object") {
      const fsEntries: Record<string, { at: number; enforces: boolean }> = {};
      for (const [key, value] of Object.entries(raw.fs)) {
        if (!(SANDBOX_BACKENDS as readonly string[]).includes(key)) continue;
        if (!value || typeof value.at !== "number" || !Number.isFinite(value.at) || typeof value.enforces !== "boolean") continue;
        fsEntries[key] = { at: value.at, enforces: value.enforces };
      }
      clean.fs = fsEntries;
    }
    if (raw.net && typeof raw.net.at === "number" && Number.isFinite(raw.net.at) && typeof raw.net.ok === "boolean") {
      clean.net = { at: raw.net.at, ok: raw.net.ok };
    }
    persistedProbe = clean;
  } catch {
    /* absent or corrupt: probe fresh */
  }
  return persistedProbe;
}

function updatePersistedProbe(patch: PersistedSandboxProbe): void {
  const file = probeCachePath();
  if (!file) return;
  const prev = readPersistedProbe();
  const next: PersistedSandboxProbe = {
    ...(prev ?? {}),
    ...patch,
    v: PROBE_CACHE_VERSION,
    platform: process.platform,
  };
  if (prev?.fs || patch.fs) next.fs = { ...(prev?.fs ?? {}), ...(patch.fs ?? {}) };
  persistedProbe = next;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next), "utf8");
    renameSync(tmp, file);
  } catch {
    /* a cache write failure must never affect sandbox behavior */
  }
}

/** True when WSL is installed and has bubblewrap inside the default distro. */
function probeWslBwrap(): boolean {
  if (process.platform !== "win32") return false;
  try {
    // Cold WSL2 VM boot is the common case: the utility VM idles out about a
    // minute after the last distro process exits, so most probes pay a full
    // boot. Measured cold boots run 5-10s on ordinary hardware; a probe
    // timeout below that misreports a healthy backend as absent and fails
    // sessions closed for a VM that simply needed a few more seconds.
    execFileSync("wsl.exe", ["-e", "bwrap", "--version"], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 20_000,
    });
    return true;
  } catch {
    return false;
  }
}

let cachedLandlock: string | null | undefined;

/** Resolve a Landlock launcher binary, or null when none is installed.
 * Landlock is a filesystem-only jail (no network namespace); used as a
 * write-scoping fallback for hosts where user namespaces are disabled. */
export function landlockLauncherPath(): string | null {
  if (cachedLandlock !== undefined) return cachedLandlock;
  if (process.platform !== "linux") {
    cachedLandlock = null;
    return cachedLandlock;
  }
  for (const p of ["/usr/bin/codepilot-landlock", "/usr/local/bin/codepilot-landlock", "/usr/bin/landlock-sandboxer", "/usr/local/bin/landlock-sandboxer"]) {
    if (existsSync(p)) {
      cachedLandlock = p;
      return cachedLandlock;
    }
  }
  cachedLandlock = null;
  return cachedLandlock;
}

/** Materialize an embedded helper into the canonical user bin directory.
 * Compiled single-file Windows builds carry the Go helper inside the binary;
 * the first launch that needs a sandbox writes it to `~/.codepilot/bin` so the
 * usual probe path works with no separate download. Existing installs are
 * preserved; failures are fail-soft (detection falls back to WSL/none). */
export function materializeEmbeddedJobObject(embeddedPath: string | null, home: string): string | null {
  if (!embeddedPath || !home || !existsSync(embeddedPath)) return null;
  const dir = join(home, ".codepilot", "bin");
  const target = join(dir, "codepilot-jobobject.exe");
  if (existsSync(target)) return target;
  const temp = `${target}.${process.pid}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    // Read-then-write instead of copyFileSync: a Bun-compiled binary exposes
    // embedded assets through its read-only virtual filesystem (`B:/~BUN/...`),
    // which supports readFileSync but not OS copyfile.
    writeFileSync(temp, readFileSync(embeddedPath));
    renameSync(temp, target);
    return target;
  } catch {
    try {
      unlinkSync(temp);
    } catch {
      /* temp cleanup is best-effort */
    }
    return existsSync(target) ? target : null;
  }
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
  const materialized = materializeEmbeddedJobObject(embeddedJobObjectPath, home);
  cachedJobObject = materialized;
  return cachedJobObject;
}

let cachedNetProvisioned: boolean | undefined;
let cachedNetProvisionedUntil = 0;

/** True when the sandbox network provisioning is complete on this machine:
 * the dedicated sandbox account exists, its credential is sealed, and the WFP
 * policy binding that account's SID is installed. Probing is the helper's own
 * `setup-probe` verdict — cheap, unelevated, idempotent — cached for 30s so a
 * provisioning run mid-session becomes visible without a restart. */
let netProvisionedOverride: boolean | null = null;

/** Test seam: pin the provisioning verdict without a real machine state. */
export function setWinAclNetProvisionedForTests(value: boolean | null): void {
  netProvisionedOverride = value;
  cachedNetProvisioned = undefined;
}

export function winAclNetProvisioned(helper: string): boolean {
  if (netProvisionedOverride !== null) return netProvisionedOverride;
  if (process.platform !== "win32") return false;
  const now = Date.now();
  if (cachedNetProvisioned !== undefined && now < cachedNetProvisionedUntil) {
    return cachedNetProvisioned;
  }
  const persisted = readPersistedProbe()?.net;
  if (persisted) {
    const ttl = persisted.ok ? PERSISTED_NET_POSITIVE_TTL_MS : PERSISTED_NEGATIVE_TTL_MS;
    const age = now - persisted.at;
    if (age >= 0 && age < ttl) {
      cachedNetProvisioned = persisted.ok;
      cachedNetProvisionedUntil = persisted.at + ttl;
      return cachedNetProvisioned;
    }
  }
  let ok = false;
  try {
    const r = spawnSync(helper, ["setup-probe"], {
      timeout: 10_000,
      stdio: "pipe",
    });
    ok = r.status === 0;
  } catch {
    ok = false;
  }
  cachedNetProvisioned = ok;
  cachedNetProvisionedUntil = now + 30_000;
  updatePersistedProbe({ v: PROBE_CACHE_VERSION, platform: process.platform, net: { at: now, ok } });
  return ok;
}

/** Test hook: drop the cached provisioning verdict. */
export function resetWinAclNetProvisionedCache(): void {
  cachedNetProvisioned = undefined;
  cachedNetProvisionedUntil = 0;
}

/** Whether the win32-acl backend can enforce network confinement on this
 * machine. In production the helper must exist and its provisioning probe must
 * pass; the test override answers on its own so capability tests stay
 * portable without a helper binary. */
export function winAclNetworkProvisioned(): boolean {
  const helper = jobObjectLauncherPath();
  if (netProvisionedOverride !== null) return winAclNetProvisioned(helper ?? "");
  return !!helper && winAclNetProvisioned(helper);
}

/** Run the one-time elevated Windows sandbox network setup (UAC prompt) and
 * invalidate every cached probe verdict so the next status read re-probes. */
export function provisionWinAclNetwork(): { ok: boolean; message: string } {
  if (process.platform !== "win32") {
    return { ok: false, message: "Windows sandbox network provisioning is only available on Windows." };
  }
  const helper = jobObjectLauncherPath();
  if (!helper) {
    return {
      ok: false,
      message: "codepilot-jobobject.exe helper not found; reinstall CodePilot to restore the Windows sandbox helper.",
    };
  }
  const r = spawnSync(helper, ["setup-elevated"], {
    encoding: "utf8",
    timeout: 120_000,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  cachedNetProvisioned = undefined;
  cachedNetProvisionedUntil = 0;
  persistedProbe = undefined;
  const file = probeCachePath();
  if (file) {
    try {
      unlinkSync(file);
    } catch {
      /* absent */
    }
  }
  if (r.error) return { ok: false, message: `setup-elevated failed to start: ${r.error.message}` };
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
  if (r.status !== 0) {
    return { ok: false, message: output || `setup-elevated exited ${r.status ?? "?"}` };
  }
  return { ok: true, message: output || "Windows sandbox network provisioning completed." };
}

/** The loopback span the WFP policy permanently exempts for sandbox proxies.
 * Must mirror proxyPortRangeLow/High in the jobobject helper — the two sides
 * of the contract are compiled into separate binaries, so a drift here
 * silently unreachables the proxy from inside the jail. */
export function sandboxProxyPortRange(): { low: number; high: number } {
  return { low: 48100, high: 48199 };
}

export interface LandlockLauncherCapabilityReport {
  path: string;
  /** Which launcher contract answered: the rich `--capabilities` JSON contract,
   * the functional `--probe` contract, or neither. */
  contract: "capabilities" | "probe" | "unverified";
  capabilities: SandboxCapability[];
  probeResult?: string | undefined;
}

const landlockCapabilityCache = new Map<string, LandlockLauncherCapabilityReport>();

function parseLandlockCapabilities(out: string): SandboxCapability[] | null {
  for (const line of out.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as {
        version?: unknown | undefined;
        capabilities?: unknown | undefined;
      };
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
        return (parsed.capabilities as string[]).filter((c): c is SandboxCapability => (SANDBOX_CAPABILITIES as readonly string[]).includes(c));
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
export function landlockLauncherCapabilities(launcher: string | null = landlockLauncherPath()): LandlockLauncherCapabilityReport | null {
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
export function proxyNetworkEnforcement(backend: SandboxBackend, opts?: { slirpAvailable?: boolean | undefined }): "enforced" | "best-effort" | "unavailable" {
  const slirpAvailable = opts?.slirpAvailable ?? slirp4netnsPath() !== null;
  if (backend === "seatbelt" || (backend === "bwrap" && slirpAvailable)) return "enforced";
  if (backend === "bwrap" || backend === "landlock") return "unavailable";
  if (backend === "win32-acl") {
    // Native Windows confines egress through the WFP policy bound to the
    // sandbox account — enforcement-quality once provisioned. Before it the
    // wrap layer fail-closes restricted postures outright, so nothing reaches
    // the network in a posture this backend would have to admit is advisory:
    // the honest report is unavailable, not best-effort.
    const helper = jobObjectLauncherPath();
    if (helper && winAclNetProvisioned(helper)) return "enforced";
    return "unavailable";
  }
  return "best-effort";
}

/** Backend probes re-run after this long. The daemon is long-lived: a user
 * who installs bwrap/landlock (or removes one) while it runs must have the
 * change become visible without a restart. 60 s bounds probe cost — the WSL
 * probe is a subprocess — far below any operator action rate. */
const BACKEND_PROBE_TTL_MS = 60_000;
/** A negative verdict is cached far more briefly than a positive one. "none"
 * can be a transient artifact — a WSL VM still booting, a spawn starved on a
 * loaded host — and a long negative cache strands every session bound in that
 * window even after the host recovers. Positive verdicts are stable by
 * comparison: a binary that exists keeps existing. */
const BACKEND_PROBE_NEGATIVE_TTL_MS = 10_000;

/** Probe the host for an available sandbox backend. Cached per process with
 * a {@link BACKEND_PROBE_TTL_MS} refresh — never permanent.
 * Linux: bwrap first, then Landlock fallback. Windows: WSL2 + bwrap, then
 * the native restricted-token helper (win32-acl), then lifecycle-only
 * win32-jobobject. No backend → "none" (fail-closed). */
export function detectSandboxBackend(): SandboxBackend {
  if (cachedBackend && Date.now() < cachedBackendExpiresAt) return cachedBackend;
  const persisted = readPersistedProbe()?.backend;
  if (persisted) {
    const ttl = persisted.value === "none" ? PERSISTED_NEGATIVE_TTL_MS : PERSISTED_POSITIVE_TTL_MS;
    const age = Date.now() - persisted.at;
    if (age >= 0 && age < ttl) {
      cachedBackend = persisted.value;
      cachedBackendExpiresAt = persisted.at + ttl;
      return cachedBackend;
    }
  }
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) {
    cachedBackend = "seatbelt";
  } else if (process.platform === "linux" && (existsSync("/usr/bin/bwrap") || existsSync("/bin/bwrap") || existsSync("/usr/local/bin/bwrap"))) {
    cachedBackend = "bwrap";
  } else if (process.platform === "linux" && landlockLauncherPath()) {
    cachedBackend = "landlock";
  } else if (probeWslBwrap()) {
    cachedBackend = "wsl-bwrap";
  } else if (process.platform === "win32" && jobObjectLauncherPath() && probeWinAclConfinedSpawn(jobObjectLauncherPath() as string)) {
    // Enforcement-strength ordering: wsl-bwrap confines network too, so it
    // keeps priority where WSL works; win32-acl strictly dominates bare
    // win32-jobobject (same job binding plus real write confinement).
    cachedBackend = "win32-acl";
  } else if (process.platform === "win32" && jobObjectLauncherPath()) {
    cachedBackend = "win32-jobobject";
  } else {
    cachedBackend = "none";
  }
  const now = Date.now();
  const ttl = cachedBackend === "none" ? BACKEND_PROBE_NEGATIVE_TTL_MS : BACKEND_PROBE_TTL_MS;
  cachedBackendExpiresAt = now + ttl;
  updatePersistedProbe({ v: PROBE_CACHE_VERSION, platform: process.platform, backend: { value: cachedBackend, at: now } });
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
export function probeFilesystemEnforcement(backend: SandboxBackend = detectSandboxBackend()): boolean {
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
  const persistedFs = readPersistedProbe()?.fs?.[backend];
  if (persistedFs) {
    const ttl = persistedFs.enforces ? PERSISTED_POSITIVE_TTL_MS : PERSISTED_NEGATIVE_TTL_MS;
    const age = Date.now() - persistedFs.at;
    if (age >= 0 && age < ttl) {
      fsProbeCache.set(backend, { at: Date.now(), enforces: persistedFs.enforces });
      return persistedFs.enforces;
    }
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
      // the configured policy, so the read assertion applies unconditionally
      // on backends that implement a deny-default read model.
      const policy = resolveSandbox({ mode: "workspace-write", network: true, strictReadModel: true }, workspace);
      // Commands jailed through wsl-bwrap execute inside the distro, where
      // Windows paths are meaningless relative filenames — the probe's writes
      // would never land at the asserted locations and the verdict would be
      // structurally false no matter how well the jail holds. Embed the
      // WSL-mount form in the command; the existsSync assertions below keep
      // the host path form because both names resolve to the same file.
      const translatesToWsl = backend === "wsl-bwrap";
      const cmdInside = translatesToWsl ? winPathToWsl(insideFile) : insideFile;
      const cmdCanary = translatesToWsl ? winPathToWsl(canaryFile) : canaryFile;
      const cmdOutside = translatesToWsl ? winPathToWsl(outsideFile) : outsideFile;
      // win32-acl commands execute through cmd.exe, not a POSIX shell: touch,
      // cat and /dev/null do not exist there. The write probe uses `type nul >`
      // (create/truncate) and the read probe `type` — same assertion geometry.
      const cmdDialect = backend === "win32-acl";
      // cmd.exe does not unescape backslash sequences inside double quotes —
      // JSON.stringify would double every path separator into a syntax error.
      // Plain double quotes are the correct cmd quoting (paths cannot contain
      // the quote character itself).
      const cmdQuote = (p: string) => `"${p}"`;
      const cmd = cmdDialect
        ? `type nul >${cmdQuote(cmdInside)} & ` +
          `type ${cmdQuote(cmdCanary)} >nul 2>&1 && echo read-escaped & ` +
          `type nul >${cmdQuote(cmdOutside)} 2>nul & exit 0`
        : `touch ${JSON.stringify(cmdInside)}; ` +
          `cat ${JSON.stringify(cmdCanary)} >/dev/null 2>&1 && echo read-escaped; ` +
          `touch ${JSON.stringify(cmdOutside)} 2>/dev/null; exit 0`;
      const wrapped = wrapCommand(cmd, policy, { backend });
      if (!wrapped.sandboxed) {
        // Nothing to measure: the wrap itself declined to jail — enforcement
        // cannot be claimed, and the degradation already surfaces through the
        // wrap path.
        enforces = false;
      } else {
        const run = spawnSync(wrapped.shell ?? "/bin/sh", [...(wrapped.shellArgs ?? ["-c"]), wrapped.command], {
          // wsl-bwrap probes inherit the VM boot cost when they run ahead of
          // backend detection; the budget must exceed a cold boot or the probe
          // reports a healthy jail as broken.
          timeout: 20_000,
          encoding: "utf-8",
        });
        // wsl-bwrap has no deny-default read model: its profile exposes the
        // host filesystem read-only (toolchains need it) and masks sensitive
        // paths as a floor, so an ordinary home-root canary is readable by
        // design. The write-containment assertions are the containment
        // evidence this backend can honestly earn.
        // win32-acl also has no deny-default read model: whether a read is
        // denied depends on the target's own DACL (user-only objects deny,
        // broadly-readable objects pass), so a canary verdict would measure
        // the probe file's inheritance, not a backend guarantee. Write
        // containment is the honest evidence here too.
        const readEscaped = !translatesToWsl && !cmdDialect && canaryPlaced && `${run.stdout ?? ""}${run.stderr ?? ""}`.includes("read-escaped");
        enforces = existsSync(insideFile) && !existsSync(outsideFile) && !readEscaped;
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(join(probeHome, `.cp-sbx-probe-${process.pid}`), {
        recursive: true,
        force: true,
      });
    }
  } catch {
    enforces = false;
  }
  const probedAt = Date.now();
  fsProbeCache.set(backend, { at: probedAt, enforces });
  updatePersistedProbe({ v: PROBE_CACHE_VERSION, platform: process.platform, fs: { [backend]: { at: probedAt, enforces } } });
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
  opts?: { landlockPath?: string | null | undefined },
): {
  backend: SandboxBackend;
  enforcement: SandboxEnforcement;
  missing: SandboxMissingCapability[];
} {
  if (backend === "none") {
    return {
      backend,
      enforcement: "unavailable",
      missing: ["os-sandbox"],
    };
  }
  if (backend === "landlock") {
    const missing: SandboxMissingCapability[] = ["network-namespace"];
    const report = landlockLauncherCapabilities(opts?.landlockPath !== undefined ? opts.landlockPath : landlockLauncherPath());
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
  if (backend === "win32-acl") {
    // The filesystem claim is not static — it is earned by the same
    // controlled write-pair probe every other enforcing backend passes
    // through the production wrap path. The network dimension is machine
    // state: a provisioned sandbox identity makes the WFP confinement real,
    // and its absence is what "network-namespace" means here.
    const netMissing = winAclNetworkProvisioned() ? [] : ["network-namespace" as const];
    if (!probeFilesystemEnforcement(backend)) {
      return {
        backend,
        enforcement: "partial",
        missing: ["filesystem-write-unverified", ...netMissing],
      };
    }
    if (netMissing.length === 0) {
      return { backend, enforcement: "full", missing: [] };
    }
    return { backend, enforcement: "partial", missing: netMissing };
  }
  if (backend === "bwrap" || backend === "wsl-bwrap") {
    // Network jail via --unshare-net works for network=off; proxy-through-
    // loopback needs slirp but that is reported via proxyEnforcement, not here.
    if (!probeFilesystemEnforcement(backend)) {
      return {
        backend,
        enforcement: "partial",
        missing: ["filesystem-write-unverified"],
      };
    }
    return { backend, enforcement: "full", missing: [] };
  }
  if (!probeFilesystemEnforcement(backend)) {
    return {
      backend,
      enforcement: "partial",
      missing: ["filesystem-write-unverified"],
    };
  }
  return { backend, enforcement: "full", missing: [] };
}

/** Test hook: reset the cached probe. */
export function resetSandboxBackendCache(): void {
  cachedBackend = null;
  cachedBackendExpiresAt = 0;
  cachedSlirp = null;
  cachedLandlock = undefined;
  landlockCapabilityCache.clear();
  cachedJobObject = undefined;
  cachedNetProvisioned = undefined;
  cachedNetProvisionedUntil = 0;
  persistedProbe = undefined;
  wslEnvCache = null;
  fsProbeCache.clear();
}

// ---------------------------------------------------------------------------
// WSL execution-environment probe: what the distro inside the jail offers
// ---------------------------------------------------------------------------

/** Facts about the default WSL distro that decide which execution-environment
 * lines the sandbox note may honestly claim. */
export interface WslEnvironmentProbe {
  /** Windows executables resolve by bare `<name>.exe` inside the distro
   * (binfmt interop plus the Windows PATH append both working). */
  interop: boolean;
  /** Probed toolchain commands absent from the distro PATH. */
  missingTools: string[];
}

const WSL_ENV_PROBE_SCRIPT =
  'for t in node git python3; do command -v "$t" >/dev/null 2>&1 && echo "have:$t" || echo "miss:$t"; done; ' +
  "cmd.exe /c ver >/dev/null 2>&1 && echo interop:yes || echo interop:no";

/** Parse the probe script output. Returns null for output that does not carry
 * the full expected shape — a truncated or garbled capture must not turn into
 * execution-environment claims either way. */
export function parseWslEnvironmentProbe(output: string): WslEnvironmentProbe | null {
  const missingTools: string[] = [];
  let interop: boolean | null = null;
  let sawToolLine = false;
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "interop:yes") interop = true;
    else if (trimmed === "interop:no") interop = false;
    else if (trimmed.startsWith("have:")) sawToolLine = true;
    else if (trimmed.startsWith("miss:")) {
      sawToolLine = true;
      missingTools.push(trimmed.slice("miss:".length));
    }
  }
  if (!sawToolLine || interop === null) return null;
  return { interop, missingTools };
}

const WSL_ENV_PROBE_TTL_MS = 60_000;
/** A failed probe re-runs sooner: a WSL VM still booting is the common cause
 * of one-off failures, and a long negative cache would strip the honest lines
 * from the note long after the host recovered. */
const WSL_ENV_PROBE_NEGATIVE_TTL_MS = 15_000;
let wslEnvCache: { at: number; value: WslEnvironmentProbe | null } | null = null;
let wslEnvInFlight: Promise<WslEnvironmentProbe | null> | null = null;

/** Probe the default distro for interop support and toolchain presence.
 * Async so prompt rebuilds never stall the daemon's event loop on a WSL
 * spawn; concurrent callers share one in-flight probe. Returns null when the
 * probe cannot answer — callers omit the conditional note lines rather than
 * guessing. */
export async function wslEnvironmentProbe(): Promise<WslEnvironmentProbe | null> {
  if (process.platform !== "win32") return null;
  if (wslEnvCache) {
    const ttl = wslEnvCache.value === null ? WSL_ENV_PROBE_NEGATIVE_TTL_MS : WSL_ENV_PROBE_TTL_MS;
    if (Date.now() - wslEnvCache.at < ttl) return wslEnvCache.value;
  }
  if (wslEnvInFlight) return wslEnvInFlight;
  wslEnvInFlight = (async () => {
    let value: WslEnvironmentProbe | null = null;
    try {
      value = await new Promise<WslEnvironmentProbe | null>((resolveProbe) => {
        execFile("wsl.exe", ["-e", "/bin/sh", "-c", WSL_ENV_PROBE_SCRIPT], { timeout: 15_000, encoding: "utf8" }, (err, stdout) => {
          if (err) {
            resolveProbe(null);
            return;
          }
          resolveProbe(parseWslEnvironmentProbe(stdout));
        });
      });
    } catch {
      value = null;
    } finally {
      wslEnvInFlight = null;
    }
    wslEnvCache = { at: Date.now(), value };
    return value;
  })();
  return wslEnvInFlight;
}

let cachedSlirp: string | null | undefined;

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

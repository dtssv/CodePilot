// OS-level sandboxing for tool execution. Two layers driven by one
// SandboxConfig: process layer (bash via sandbox-exec/bwrap/WSL) and tool
// layer (assertPathAllowed validates paths before I/O). Pure Node;
// dependency-free; never throws from detection.

import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import type { SandboxBackend, SandboxEnforcement, SandboxUnavailable } from "./types.js";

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

let cachedLandlock: string | null | undefined = undefined;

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

export interface LandlockLauncherCapabilityReport {
  path: string;
  /** Which launcher contract answered: the rich `--capabilities` JSON contract,
   * the functional `--probe` contract, or neither. */
  contract: "capabilities" | "probe" | "unverified";
  capabilities: string[];
  probeResult?: string;
}

const landlockCapabilityCache = new Map<string, LandlockLauncherCapabilityReport>();

function parseLandlockCapabilities(out: string): string[] | null {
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
        return parsed.capabilities as string[];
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
      timeout: 2_000,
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

/** Probe the host for an available sandbox backend. Cached per process.
 * Linux: bwrap first, then Landlock fallback. Windows: WSL2 + bwrap.
 * No backend → "none" (fail-closed). */
export function detectSandboxBackend(): SandboxBackend {
  if (cachedBackend) return cachedBackend;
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
  } else {
    cachedBackend = "none";
  }
  return cachedBackend;
}

/**
 * How strongly the selected backend can enforce sandbox policy.
 * Landlock is filesystem-only → `partial`. No backend → `unavailable`.
 */
export function detectSandboxEnforcement(
  backend: SandboxBackend = detectSandboxBackend(),
  opts?: { landlockPath?: string | null },
): { backend: SandboxBackend; enforcement: SandboxEnforcement; missing: string[] } {
  if (backend === "none") {
    return {
      backend,
      enforcement: "unavailable",
      missing: ["os-sandbox"],
    };
  }
  if (backend === "landlock") {
    const missing = ["network-namespace"];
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
  if (backend === "bwrap" || backend === "wsl-bwrap") {
    // Network jail via --unshare-net works for network=off; proxy-through-
    // loopback needs slirp but that is reported via proxyEnforcement, not here.
    return { backend, enforcement: "full", missing: [] };
  }
  return { backend, enforcement: "full", missing: [] };
}

/** Test hook: reset the cached probe. */
export function resetSandboxBackendCache(): void {
  cachedBackend = null;
  cachedSlirp = null;
  cachedLandlock = undefined;
  landlockCapabilityCache.clear();
}

let cachedSlirp: string | null | undefined = undefined;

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

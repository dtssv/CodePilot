// Backend capability matrix: what each OS sandbox backend can actually
// enforce, honestly. The point is fail-closed transparency — a capability the
// backend cannot guarantee must surface as an explicit degradation in status
// and prompts rather than silently presenting a jail that is not there.
// Entries are grounded in the wrapping implementations (wrap.ts /
// seatbeltProfile.ts), not aspirations: when the implementation changes, the
// matrix entry must change with it.

import type { SandboxBackend } from "@codepilot/contracts/sandbox.js";
import { detectSandboxBackend, probeFilesystemEnforcement, winAclNetworkProvisioned } from "./backend.js";

type CapabilityLevel =
  /** Enforced by the OS mechanism itself — bypass requires breaking the kernel primitive. */
  | "enforced"
  /** Partially enforced or cooperative — a determined process can bypass it (e.g. env-var proxy hints). */
  | "partial"
  /** Not enforced at all. */
  | "none";

interface BackendCapabilities {
  backend: SandboxBackend;
  /** Write confinement to the writable roots. */
  filesystem: CapabilityLevel;
  /** Egress control (deny / proxy / allowlist). */
  network: CapabilityLevel;
  /** Sensitive-path masking (credential files unreadable inside the jail). */
  credentialMasking: CapabilityLevel;
  /** Environment scrubbing of credential-shaped variables. */
  envScrub: CapabilityLevel;
  /** Resource limits (process/memory) — fork-bomb resistance. */
  resourceLimits: CapabilityLevel;
  /** Human-readable degradation notes for capabilities below "enforced". */
  degradations: string[];
}

const WIN32_ACL_NETWORK_UNPROVISIONED_NOTE =
  "network enforcement is provisioning-conditional: after the one-time elevated `codepilot-jobobject.exe setup-elevated` install, the dedicated sandbox account plus its WFP policy confine egress at enforcement quality (deny/proxy both real); before it, restricted network postures fail closed at wrap time instead of running with advisory egress — only an explicit full network policy runs, without OS egress confinement; the runtime layer reports which state this machine is in";

const MATRIX: Record<SandboxBackend, Omit<BackendCapabilities, "backend">> = {
  seatbelt: {
    filesystem: "enforced",
    network: "enforced",
    credentialMasking: "enforced",
    envScrub: "partial",
    resourceLimits: "none",
    degradations: [
      "env scrub is cooperative: credential-shaped variables are filtered at launch, but the profile cannot stop a process reading them before filtering in shared environments",
      "no resource limits: seatbelt does not bound process count or memory — a fork bomb inside the jail affects the host",
    ],
  },
  bwrap: {
    filesystem: "enforced",
    network: "enforced",
    credentialMasking: "enforced",
    envScrub: "partial",
    resourceLimits: "partial",
    degradations: [
      "env scrub is cooperative (launch-time filtering)",
      "resource limits partial: private /proc and /dev limit visibility, but no cgroup CPU/memory bounds",
    ],
  },
  landlock: {
    filesystem: "enforced",
    network: "none",
    credentialMasking: "partial",
    envScrub: "partial",
    resourceLimits: "none",
    degradations: [
      "NETWORK NOT ENFORCED: Landlock is filesystem-only — it cannot isolate network. Restricted network modes (off/proxy) fail closed at wrap time instead of running with full egress; only an explicitly full (or escalated single-command) network posture runs, without OS egress confinement",
      "process hardening (ptrace / process_vm / io_uring / AF_UNIX socket denial) is armed through setpriv --seccomp-filter before the Landlock launcher; it is not available when the host's util-linux lacks that option and the backend then fails closed",
      "credential masking partial: the launcher grants access rather than masking paths — sensitive reads fall back to the file-tool floor and bash token ask",
      "no resource limits",
    ],
  },
  "win32-acl": {
    filesystem: "enforced",
    // Unprovisioned baseline. backendCapabilities raises this to "enforced"
    // when this machine has completed the elevated network provisioning.
    network: "none",
    credentialMasking: "partial",
    envScrub: "partial",
    resourceLimits: "partial",
    degradations: [
      WIN32_ACL_NETWORK_UNPROVISIONED_NOTE,
      "READS NOT CONFINED: the token is write-restricted by necessity — a fully restricted token cannot initialize a process (verified: dies before main) — so even user-only-DACL credential files remain readable inside the jail; sensitive reads rely entirely on the file-tool floor and bash token ask",
      "env scrub is cooperative (launch-time filtering): the confined child inherits exactly what the launcher was spawned with — the scrub lives in the spawn call chain, not in the token",
      "resource limits partial: the job object caps concurrent process count, but memory is unbounded — a balloon inside the jail still consumes the host",
      "grants are standing host-visible ACL mutations: workspace write ACEs persist across sessions by design (same path re-derives the same capability SID) and are removed only by explicit revocation",
      "protected-subpath carve covers paths existing at wrap time: a protected directory deleted and recreated inside the jail inherits only the root grant until the next wrap re-carves it (same object-bound threshold as bwrap --ro)",
    ],
  },
  "win32-jobobject": {
    filesystem: "none",
    network: "none",
    credentialMasking: "none",
    envScrub: "partial",
    resourceLimits: "partial",
    degradations: [
      "process-tree lifecycle only: the job binds child lifetime to the launcher (TerminateJobObject semantics); it does not confine writes, mask credentials, or isolate network — those layers are restricted-token/ACL work",
      "env scrub is cooperative (launch-time filtering in the spawn call chain, same as every backend) — the job itself adds nothing",
      "resource limits partial: the job object caps concurrent process count, but memory is unbounded — a balloon inside the jail still consumes the host",
    ],
  },
  "wsl-bwrap": {
    filesystem: "enforced",
    network: "enforced",
    credentialMasking: "enforced",
    envScrub: "partial",
    resourceLimits: "partial",
    degradations: [
      "path translation boundary: Windows paths outside the translated workspace share host semantics — the jail boundary is the WSL filesystem view",
      "env scrub cooperative; resource limits partial (no cgroup bounds)",
    ],
  },
  none: {
    filesystem: "none",
    network: "none",
    credentialMasking: "none",
    envScrub: "none",
    resourceLimits: "none",
    degradations: ["NO BACKEND AVAILABLE: nothing is enforced — with fallback=deny bash is refused, with fallback=allow commands run bare on the host"],
  },
};

/** The capability matrix entry for a backend. Design levels are the ceiling;
 * the live backend is then measured through the production wrap path, and a
 * failed probe can only lower a claim, never raise one. */
export function backendCapabilities(backend: SandboxBackend): BackendCapabilities {
  const caps: BackendCapabilities = {
    backend,
    ...MATRIX[backend],
    degradations: [...MATRIX[backend].degradations],
  };
  if (backend === "win32-acl") {
    // Machine state, not backend design, decides the network ceiling: WFP
    // confinement is real only after the elevated provisioning install.
    if (winAclNetworkProvisioned()) {
      caps.network = "enforced";
      caps.degradations = caps.degradations.filter((d) => d !== WIN32_ACL_NETWORK_UNPROVISIONED_NOTE);
    } else {
      caps.network = "none";
    }
  }
  if (backend === "none" || backend !== detectSandboxBackend()) return caps;
  if (backend === "seatbelt" || backend === "bwrap" || backend === "wsl-bwrap" || backend === "win32-acl") {
    if (!probeFilesystemEnforcement(backend) && caps.filesystem === "enforced") {
      caps.filesystem = "none";
      caps.degradations = [...caps.degradations, "measured: the filesystem confinement probe failed on this host, so write isolation is not claimed"];
    }
  }
  return caps;
}

/** Degradation notes that must surface when the network policy claims
 * enforcement the backend cannot deliver. Empty when honest. */
export function networkDegradationNotes(backend: SandboxBackend, networkConfigured: boolean): string[] {
  if (!networkConfigured) return [];
  if (backend === "win32-acl") {
    // Machine state decides, not backend design: provisioned machines confine
    // egress for real. Without provisioning the wrap layer fail-closes any
    // restricted posture; only an explicit full network policy can run, with
    // no OS egress confinement.
    if (winAclNetworkProvisioned()) return [];
    return [
      `sandbox backend "win32-acl" cannot enforce the network policy until the sandbox network identity ` +
        `is provisioned (one-time elevated: codepilot-jobobject.exe setup-elevated) — restricted network ` +
        `postures fail closed at wrap time; an explicit full network policy runs without OS egress confinement. ` +
        `Treat the sandbox as filesystem-only on this host.`,
    ];
  }
  const caps = backendCapabilities(backend);
  if (caps.network === "enforced") return [];
  if (caps.network === "none") {
    return [
      `sandbox backend "${backend}" cannot enforce the network policy — egress is unrestricted despite the configuration. ` +
        `Treat the sandbox as filesystem-only on this host.`,
    ];
  }
  return [`sandbox backend "${backend}" enforces network only partially — determined processes can bypass it.`];
}

/** Whether the backend's filesystem confinement is real enough to admit
 * write-capable execution as "sandboxed" at all — THE fail-closed decision
 * input for wrapCommand. False means the backend must not claim confinement
 * even when its binary exists and wraps the process (win32-jobobject today:
 * lifecycle binding without write isolation). */
export function filesystemEnforced(backend: SandboxBackend): boolean {
  return MATRIX[backend].filesystem === "enforced";
}

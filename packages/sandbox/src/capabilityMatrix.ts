// Backend capability matrix: what each OS sandbox backend can actually
// enforce, honestly. The point is fail-closed transparency — a capability the
// backend cannot guarantee must surface as an explicit degradation in status
// and prompts rather than silently presenting a jail that is not there.
// Entries are grounded in the wrapping implementations (wrap.ts /
// seatbeltProfile.ts), not aspirations: when the implementation changes, the
// matrix entry must change with it.

import type { SandboxBackend } from "@codepilot/contracts/sandbox.js";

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
      "NETWORK NOT ENFORCED: Landlock is filesystem-only — a sandboxed command retains full network access; the network policy is advisory only on this backend",
      "credential masking partial: the launcher grants access rather than masking paths — sensitive reads fall back to the file-tool floor and bash token ask",
      "no resource limits",
    ],
  },
  "win32-acl": {
    filesystem: "enforced",
    network: "none",
    credentialMasking: "partial",
    envScrub: "none",
    resourceLimits: "none",
    degradations: [
      "NETWORK NOT ENFORCED: ACL/integrity-level confinement is filesystem-only — a sandboxed command retains full network access; the network policy is advisory only on this backend",
      "READS NOT CONFINED: the token is write-restricted by necessity — a fully restricted token cannot initialize a process (verified: dies before main) — so even user-only-DACL credential files remain readable inside the jail; sensitive reads rely entirely on the file-tool floor and bash token ask",
      "no environment scrub yet: the confined process inherits the launcher's environment including credential-shaped variables",
      "no resource limits: the job object binds process-tree lifetime but does not cap process count or memory — a fork bomb inside the jail affects the host",
      "grants are standing host-visible ACL mutations: workspace write ACEs persist across sessions by design (same path re-derives the same capability SID) and are removed only by explicit revocation",
    ],
  },
  "win32-jobobject": {
    filesystem: "none",
    network: "none",
    credentialMasking: "none",
    envScrub: "none",
    resourceLimits: "none",
    degradations: [
      "process-tree lifecycle only: the job binds child lifetime to the launcher (TerminateJobObject semantics); it does not confine writes, mask credentials, scrub the environment, or isolate network — those layers are restricted-token/ACL work",
      "no resource limits yet: job memory/process caps are helper-contract additions beyond the v1 termination scope",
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
    degradations: [
      "NO BACKEND AVAILABLE: nothing is enforced — with fallback=deny bash is refused, with fallback=allow commands run bare on the host",
    ],
  },
};

/** The capability matrix entry for a backend. Pure lookup — the matrix is
 * static data because the backends' OS primitives are static facts. */
export function backendCapabilities(backend: SandboxBackend): BackendCapabilities {
  return { backend, ...MATRIX[backend] };
}

/** Degradation notes that must surface when the network policy claims
 * enforcement the backend cannot deliver. Empty when honest. */
export function networkDegradationNotes(backend: SandboxBackend, networkConfigured: boolean): string[] {
  if (!networkConfigured) return [];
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

// Sandbox policy session bind: live mode/status, delivery roots, writable-path
// expansion. Permission preset/rules live in `../permissions/sessionBind.js`.

import type { SandboxMissingCapability } from "@codepilot/contracts/sandbox.js";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  alwaysPersistScope,
  describeInvalidResolution,
  isAlwaysGrant,
  normalizePermissionResolution,
  VALID_PERMISSION_RESOLUTIONS,
} from "@codepilot/contracts/permissionResolution.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { PermissionRequest, PermissionResolution, SandboxConfig } from "@codepilot/contracts/permissions.js";
import { mergeDeliveryRoots } from "@codepilot/platform/deliveryRoots.js";
import {
  addWritableRoot,
  buildSandboxUnavailable,
  detectSandboxBackend,
  detectSandboxEnforcement,
  isInsideWorkingSet,
  type ResolvedSandbox,
  resolveSandbox,
  type SandboxBackend,
  type SandboxUnavailable,
} from "./sandbox.js";

/** Sandbox availability status returned by {@link getSandboxStatus} and
 * {@link setSandboxMode}. When `unavailable` is true the active sandbox
 * mode has no usable OS backend and bash is being refused (fail-closed);
 * `reason` then carries structured, platform-specific install guidance. */
export interface SandboxStatus {
  mode: ResolvedSandbox["mode"];
  unavailable: boolean;
  backend: SandboxBackend;
  /** How completely the backend can enforce policy (Landlock = partial). */
  enforcement: "full" | "partial" | "unavailable";
  /** Capabilities the backend cannot enforce (closed vocabulary — see types.ts). */
  missing: SandboxMissingCapability[];
  /** Seatbelt read confinement posture, present only where the read model
   * exists (macOS seatbelt). "open" is the workspace-write contract (host
   * reads stay sandboxed); "legacy" is only for older daemons. */
  readModel?: "strict" | "open" | "legacy" | undefined;
  /** Normalized egress posture. `enforcement` distinguishes an OS-enforced
   * proxy from a cooperative environment-variable proxy. */
  network: {
    mode: ResolvedSandbox["networkPolicy"]["mode"];
    enforcement?: "enforced" | "best-effort" | "unavailable" | undefined;
    defaulted?: boolean | undefined;
    allowCount: number;
    /** Why egress is blocked when the default could not be a proxy. */
    reason?: string | undefined;
  };
  /** Configured openings beyond the built-in workspace/system surface:
   * `sandbox.readablePaths` / `sandbox.writablePaths` after resolution.
   * An auditor reconstructing what the jail could see starts here — the
   * openings are user config, so silence about them would hide policy. */
  openings: { readable: string[]; writable: string[] };
  reason?: SandboxUnavailable | undefined;
}

/** Narrow sink sandbox wiring needs from the hook engine — declared here so
 * sandbox never imports the hooks folder (dependency inversion: the consumer
 * owns the interface). HookEngine satisfies it structurally. */
/** Narrow mirror of the permission engine surface sandbox wiring drives —
 * consumer-owned interface (dependency inversion): PermissionEngine satisfies
 * it structurally, so sandbox never imports the permissions folder. */
interface SandboxPermissionSink {
  setSandbox(policy: ResolvedSandbox | undefined, cwd: string, opts?: { osEnforced?: boolean | undefined }): void;
  setDeliveryRoots(roots: readonly string[]): void;
  addWorkingDirectory(dir: string): void;
}

/** Live answer to "is the active sandbox mode without a usable OS backend".
 * Backend absence is often transient — a WSL VM still booting when the
 * session bound, a spawn starved on a loaded host — so this is re-evaluated
 * from current detection (TTL-cached, cheap) rather than frozen at bind
 * time: sessions self-heal when the backend appears, and the inverse
 * direction stays fail-closed because a backend that vanishes mid-session
 * is re-detected on the same path. */
export function sandboxUnavailableNow(host: { sandboxResolution: ResolvedSandbox }): boolean {
  return host.sandboxResolution.mode !== "off" && detectSandboxBackend() === "none" && host.sandboxResolution.fallback === "deny";
}

interface CommandSandboxSink {
  setCommandSandbox(policy: ResolvedSandbox | undefined): void;
}

export type SandboxHost = {
  config: CodepilotConfig;
  setConfig(value: CodepilotConfig): void;
  sandboxResolution: ResolvedSandbox;
  setSandboxResolution(value: ResolvedSandbox): void;
  permissionEngine: SandboxPermissionSink;
  hooks: CommandSandboxSink;
  deliveryRoots: readonly string[];
  setDeliveryRoots(value: readonly string[]): void;
  cwd: string;
  onPermissionRequest?: ((req: PermissionRequest) => Promise<PermissionResolution>) | undefined;
  emitSystemNotice?(input: { id: string; kind: string; text: string }): void;
  steerSystem(text: string): void;
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" | undefined }): Promise<void>;
};

/** Current sandbox policy (read-only view for hosts/tests). */
export function getSandbox(host: SandboxHost): ResolvedSandbox {
  return host.sandboxResolution;
}

/** Add a directory as a task delivery root (session-scoped).
 * Mutates the live array in place so mid-turn ToolContext stays current. */
export function addDeliveryRoot(host: SandboxHost, dir: string): void {
  const merged = mergeDeliveryRoots(host.deliveryRoots, [dir]);
  host.setDeliveryRoots(merged);
  // Keep the permission engine's boundary check in sync — a delivery root is
  // part of the in-boundary working set.
  host.permissionEngine.setDeliveryRoots(host.deliveryRoots);
  void host.rebuildSystemPrompt({ scope: "volatile" }).catch(() => undefined);
}

/** Current delivery roots (copy). */
export function getDeliveryRoots(host: SandboxHost): string[] {
  return [...host.deliveryRoots];
}

/**
 * When the user names target directories in a prompt, propose opening the OS
 * sandbox for them. Prose mentions are *candidates* only:
 *  - always ask the host (including under `yolo` / `auto-edit`) — yolo means
 *    "don't ask about tool calls", not "guess directories from free text";
 *  - on allow/always → expand the jail AND promote the dir to a delivery root;
 *  - on deny → leave blocked.
 * No permission handler → leave blocked (never silently widen from prose).
 */
export async function grantSandboxForMentionedRoots(
  host: SandboxHost,
  dirs: string[],
  opts: {
    onPersistGrant?: ((dir: string, scope: "repo" | "user") => Promise<void> | void) | undefined;
  } = {},
): Promise<void> {
  const sandbox = host.sandboxResolution;
  const sandboxActive = sandbox.mode !== "off";
  // The in-boundary working set the permission engine uses: cwd + configured
  // extra dirs + session delivery roots (+ sandbox writable roots only while
  // the sandbox is active). Paths already inside need no fresh approval.
  const workingRoots = [
    host.cwd,
    ...host.deliveryRoots,
    ...(host.config.permissions?.additionalWorkingDirectories ?? []),
    ...(sandboxActive ? (sandbox.writableRoots ?? []) : []),
  ];
  for (const raw of dirs) {
    const dir = resolve(host.cwd, raw);
    if (isInsideWorkingSet(dir, host.cwd, workingRoots)) {
      // Already writable in an active jail: still promote as a delivery root
      // so the model treats it as an in-boundary deliverable target. With the
      // sandbox off there is no jail to rely on, so leave the working set
      // untouched (a prompt mention alone must not silently widen access).
      if (sandboxActive) addDeliveryRoot(host, dir);
      continue;
    }
    // Always ask. No handler → leave blocked; a later per-tool prompt still
    // guards. Never auto-expand from prose, even under yolo/auto-edit.
    if (!host.onPermissionRequest) continue;
    let resolution: PermissionResolution;
    const sandboxReason =
      sandbox.mode === "workspace-write"
        ? `You asked to work in “${dir}”, which is outside the sandbox's writable roots. ` +
          `Allow once grants it for this session; Always (project) or Always (global) also saves it to sandbox.writablePaths.`
        : sandbox.mode === "read-only"
          ? `You asked to work in “${dir}”, which is outside the active workspace. ` +
            `Allow once grants this folder for this session's reads and tools; the sandbox stays read-only so writes remain blocked.`
          : `You asked to work in “${dir}”, which is outside the active workspace. ` +
            `Allow once grants this folder for this session; Always (project) or Always (global) also saves it to sandbox.writablePaths.`;
    try {
      resolution = await host.onPermissionRequest({
        requestId: `sandbox_grant_${Math.random().toString(36).slice(2, 10)}`,
        toolName: "sandbox",
        input: { path: dir },
        reason: sandboxReason,
        sandboxExpand: { path: dir },
      });
    } catch {
      continue; // host error → leave blocked; per-tool prompt still guards
    }
    // A decline-with-feedback object means "don't widen access, but the user
    // left a correction" — there is no tool_result to attach it to here
    // (the grant is pre-emptive, not a tool call), so surface the feedback to
    // the model as a steering notice so its next step sees the instruction.
    // A plain deny stays silent. Invalid answers deny like everywhere else
    // and leave transcript evidence of the contract breach.
    const answer = normalizePermissionResolution(resolution);
    if ("invalid" in answer) {
      host.emitSystemNotice?.({
        id: `perm_invalid_${randomUUID()}`,
        kind: "permission_resolution_invalid",
        text:
          `The permission handler returned an invalid resolution for the workspace grant of ` +
          `“${dir}” (${describeInvalidResolution(answer.invalid)}), so the grant was denied. ` +
          `Valid resolutions are ${VALID_PERMISSION_RESOLUTIONS}.`,
      });
    }
    if (answer.decision === "allow" || isAlwaysGrant(answer.decision)) {
      await expandWritablePath(host, dir);
      const persistScope = alwaysPersistScope(answer.decision);
      if (persistScope) {
        await opts.onPersistGrant?.(dir, persistScope);
      }
      addDeliveryRoot(host, dir);
    } else if (answer.decision === "deny" && !answer.abortTurn && answer.feedback !== undefined && answer.feedback.trim().length > 0) {
      host.steerSystem(`The user declined to grant workspace access to “${dir}” and ` + `instructed: ${answer.feedback.trim()}`);
    }
  }
}

export async function expandWritablePath(host: SandboxHost, dir: string): Promise<string> {
  // A granted root must exist to be enforceable under bwrap, so create the
  // chain host-side instead of relying on any ancestor widening. Best-effort:
  // a path the host cannot create stays as an exact inert grant — the literal
  // profile rules still cover it, so it self-heals the moment the directory
  // comes into being, and writes to a path nobody can create fail as ordinary
  // filesystem errors rather than grant errors.
  if (!existsSync(dir)) {
    await mkdir(dir, { recursive: true }).catch(() => undefined);
  }
  addWritableRoot(host.sandboxResolution, dir);
  host.setConfig({
    ...host.config,
    sandbox: {
      ...host.config.sandbox,
      mode: host.config.sandbox?.mode ?? host.sandboxResolution.mode,
      writablePaths: [...host.sandboxResolution.writablePaths],
    },
  });
  host.permissionEngine.setSandbox(host.sandboxResolution, host.cwd);
  // The granted folder is now part of the in-boundary working set too (the
  // boundary policy reads it alongside writable roots).
  host.permissionEngine.addWorkingDirectory(dir);
  // Refresh volatile sessionNotes (sandbox extras) only — writable-path
  // grants must not rewrite the cached stableContext / staticPrefix.
  void host.rebuildSystemPrompt({ scope: "volatile" }).catch(() => undefined);
  return resolve(dir);
}

/**
 * Hot-apply a new sandbox mode to the LIVE session (the host also persists it
 * to the user config so the next session inherits it). Re-resolves the policy,
 * re-wires the permission engine + command-hook sandbox, recomputes the
 * "no OS backend" availability flag so the next bash command runs under the
 * new policy.
 *
 * The only mutation entry point for the mode: writes go through the same
 * `resolveSandbox` + `setSandbox` path as startup.
 */
export function setSandboxMode(host: SandboxHost, mode: ResolvedSandbox["mode"]): SandboxStatus {
  // Only the mode changes; the user's other sandbox settings stay.
  replacePolicy(host, { ...host.config.sandbox, mode });
  return getSandboxStatus(host);
}

/**
 * Apply re-read sandbox settings. What the user changed during the session — a
 * switched mode, granted folders — stays; what only the previous settings
 * opened is closed again. Returns whether the network policy changed, in which
 * case the caller restarts the egress proxy.
 */
export function applySandboxConfig(host: SandboxHost, previous: SandboxConfig | undefined, next: SandboxConfig | undefined): { networkChanged: boolean } {
  const before = resolveSandbox(previous, host.cwd);
  const configured = new Set(before.writablePaths);
  const granted = host.sandboxResolution.writablePaths.filter((dir) => !configured.has(dir));
  const switched = host.sandboxResolution.mode !== before.mode;
  const networkChanged = JSON.stringify(before.networkPolicy) !== JSON.stringify(resolveSandbox(next, host.cwd).networkPolicy);
  replacePolicy(
    host,
    {
      ...next,
      ...(switched ? { mode: host.sandboxResolution.mode } : {}),
      writablePaths: [...(next?.writablePaths ?? []), ...granted],
    },
    { keepProxy: !networkChanged },
  );
  return { networkChanged };
}

/** Resolve new settings and hand the policy to everything that enforces it. */
function replacePolicy(host: SandboxHost, sandbox: SandboxConfig, opts: { keepProxy: boolean } = { keepProxy: true }): void {
  host.setConfig({ ...host.config, sandbox });
  const { proxyUrl, proxyEnforcement, networkPolicy } = host.sandboxResolution;
  const nextResolution = resolveSandbox(sandbox, host.cwd);
  host.setSandboxResolution(nextResolution);
  if (opts.keepProxy && networkPolicy.mode === "proxy" && proxyUrl && nextResolution.networkPolicy.mode === "proxy") {
    nextResolution.proxyUrl = proxyUrl;
    nextResolution.proxyEnforcement = proxyEnforcement;
  }
  host.permissionEngine.setSandbox(host.sandboxResolution, host.cwd);
  host.hooks.setCommandSandbox(host.config.hookSandbox === false ? undefined : host.sandboxResolution);
  // A command already running keeps the old policy; the next one gets the new one.
  // The note about the sandbox is volatile, so the cached prefix is untouched.
  void host.rebuildSystemPrompt({ scope: "volatile" }).catch(() => undefined);
}

function networkStatusReason(host: SandboxHost): string | undefined {
  const policy = host.sandboxResolution;
  if (policy.mode === "off") return undefined;
  if (policy.networkPolicy.mode === "off" && policy.networkPolicy.defaulted) {
    return `Network is blocked because the ${detectSandboxBackend()} sandbox cannot force traffic through the local proxy.`;
  }
  if (policy.networkPolicy.mode === "proxy" && !policy.proxyUrl) {
    return "Network is blocked because the local allowlist proxy is not running.";
  }
  return undefined;
}

/** Sandbox availability status. When `unavailable` is true, bash commands
 * are being refused because sandbox mode is active but no OS backend
 * exists and fallback is "deny". The host should surface this to the
 * user (e.g. a warning banner) — `reason` carries structured, platform
 * specific install guidance when unavailable. */
export function getSandboxStatus(host: SandboxHost): SandboxStatus {
  const probed = detectSandboxEnforcement();
  const unavailable = sandboxUnavailableNow(host);
  const missing: SandboxMissingCapability[] = unavailable ? ["os-sandbox"] : [...probed.missing];
  let enforcement: SandboxStatus["enforcement"] = unavailable ? "unavailable" : probed.enforcement;
  if (
    host.sandboxResolution.networkPolicy.mode === "proxy" &&
    (host.sandboxResolution.proxyEnforcement === "best-effort" || host.sandboxResolution.proxyEnforcement === "unavailable") &&
    !missing.includes("network-proxy-os-enforcement")
  ) {
    missing.push("network-proxy-os-enforcement");
    if (enforcement === "full") enforcement = "partial";
  }
  return {
    mode: host.sandboxResolution.mode,
    unavailable,
    backend: probed.backend,
    enforcement,
    missing,
    // Strict reads are implemented by the seatbelt and bwrap backends; on
    // other platforms/backends the read model is not yet enforceable and the
    // field stays absent rather than claiming a posture that is not real.
    ...(process.platform === "darwin" || process.platform === "linux"
      ? {
          readModel: host.sandboxResolution.strictReadModel === true ? ("strict" as const) : ("open" as const),
        }
      : {}),
    network: {
      mode: host.sandboxResolution.networkPolicy.mode,
      enforcement: host.sandboxResolution.proxyEnforcement,
      defaulted: host.sandboxResolution.networkPolicy.defaulted,
      allowCount: host.sandboxResolution.networkPolicy.allow.length,
      ...(networkStatusReason(host) ? { reason: networkStatusReason(host) } : {}),
    },
    openings: {
      readable: [...(host.sandboxResolution.readableRoots ?? [])],
      writable: [...host.sandboxResolution.writablePaths],
    },
    reason: unavailable ? buildSandboxUnavailable() : undefined,
  };
}

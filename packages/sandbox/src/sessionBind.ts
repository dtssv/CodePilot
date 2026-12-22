// Sandbox policy session bind: live mode/status, delivery roots, writable-path
// expansion. Permission preset/rules live in `../permissions/sessionBind.js`.

import type { SandboxMissingCapability } from "@codepilot/contracts/sandbox.js";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { describeInvalidResolution, normalizePermissionResolution } from "@codepilot/contracts/permissionResolution.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";
import type { PermissionRequest, PermissionResolution } from "@codepilot/contracts/permissions.js";
import {
  mergeDeliveryRoots,
} from "@codepilot/paths/deliveryRoots.js";
import type { PersistentShell } from "./persistentShell.js";
import {
  addWritableRoot,
  buildSandboxUnavailable,
  detectSandboxBackend,
  detectSandboxEnforcement,
  isWriteOutsideSandbox,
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
  readModel?: "strict" | "open" | "legacy";
  /** Normalized egress posture. `enforcement` distinguishes an OS-enforced
   * proxy from a cooperative environment-variable proxy. */
  network: {
    mode: ResolvedSandbox["networkPolicy"]["mode"];
    enforcement?: "enforced" | "best-effort" | "unavailable";
    defaulted?: boolean;
    allowCount: number;
  };
  /** Configured openings beyond the built-in workspace/system surface:
   * `sandbox.readablePaths` / `sandbox.writablePaths` after resolution.
   * An auditor reconstructing what the jail could see starts here — the
   * openings are user config, so silence about them would hide policy. */
  openings: { readable: string[]; writable: string[] };
  reason?: SandboxUnavailable;
}

/** Narrow sink sandbox wiring needs from the hook engine — declared here so
 * sandbox never imports the hooks folder (dependency inversion: the consumer
 * owns the interface). HookEngine satisfies it structurally. */
/** Narrow mirror of the permission engine surface sandbox wiring drives —
 * consumer-owned interface (dependency inversion): PermissionEngine satisfies
 * it structurally, so sandbox never imports the permissions folder. */
interface SandboxPermissionSink {
  setSandbox(policy: ResolvedSandbox | undefined, cwd: string, opts?: { osEnforced?: boolean }): void;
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
export function sandboxUnavailableNow(host: {
  sandboxResolution: ResolvedSandbox;
}): boolean {
  return (
    host.sandboxResolution.mode !== "off" &&
    detectSandboxBackend() === "none" &&
    host.sandboxResolution.fallback === "deny"
  );
}

interface CommandSandboxSink {
  setCommandSandbox(policy: ResolvedSandbox | undefined): void;
}

export type SandboxHost = {
  config: CodepilotConfig;
  sandboxResolution: ResolvedSandbox;
  permissionEngine: SandboxPermissionSink;
  persistentShell: PersistentShell | null;
  hooks: CommandSandboxSink;
  deliveryRoots: string[];
  cwd: string;
  onPermissionRequest?: (
    req: PermissionRequest,
  ) => Promise<PermissionResolution>;
  emitSystemNotice?(input: { id: string; kind: string; text: string }): void;
  steerSystem(text: string): void;
  startPersistentShell(): PersistentShell | null;
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" }): Promise<void>;
};

/** Current sandbox policy (read-only view for hosts/tests). */
export function getSandbox(host: SandboxHost): ResolvedSandbox {
  return host.sandboxResolution;
}

/** Add a directory as a task delivery root (session-scoped).
 * Mutates the live array in place so mid-turn ToolContext stays current. */
export function addDeliveryRoot(host: SandboxHost, dir: string): void {
  const merged = mergeDeliveryRoots(host.deliveryRoots, [dir]);
  host.deliveryRoots.length = 0;
  host.deliveryRoots.push(...merged);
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
  opts: { onPersistGrant?: (dir: string) => Promise<void> | void } = {},
): Promise<void> {
  if (host.sandboxResolution.mode === "off" || host.sandboxResolution.mode === "read-only") return;
  for (const raw of dirs) {
    const dir = resolve(host.cwd, raw);
    // Already writable in the jail → still promote as a delivery root so the
    // model treats it as an in-boundary deliverable target.
    if (!isWriteOutsideSandbox(dir, host.sandboxResolution, host.cwd)) {
      addDeliveryRoot(host, dir);
      continue;
    }
    // Always ask. No handler → leave blocked; a later per-write prompt still
    // guards. Never auto-expand from prose, even under yolo/auto-edit.
    if (!host.onPermissionRequest) continue;
    let resolution: PermissionResolution;
    try {
      resolution = await host.onPermissionRequest({
        requestId: `sandbox_grant_${Math.random().toString(36).slice(2, 10)}`,
        toolName: "sandbox",
        input: { path: dir },
        reason:
          `You asked to work in “${dir}”, which is outside the sandbox's writable roots. ` +
          `Allow once grants it for this session; Always also saves it to sandbox.writablePaths.`,
        sandboxExpand: { path: dir },
      });
    } catch {
      continue; // host error → leave blocked; per-write prompt still guards
    }
    // A decline-with-feedback object means "don't widen the jail, but the
    // user left a correction" — there is no tool_result to attach it to here
    // (the sandbox grant is pre-emptive, not a tool call), so surface the
    // feedback to the model as a steering notice so its next step sees the
    // instruction. A plain deny stays silent. Invalid answers deny like
    // everywhere else and leave transcript evidence of the contract breach.
    const answer = normalizePermissionResolution(resolution);
    if ("invalid" in answer) {
      host.emitSystemNotice?.({
        id: `perm_invalid_${randomUUID()}`,
        kind: "permission_resolution_invalid",
        text:
          `The permission handler returned an invalid resolution for the sandbox grant of ` +
          `“${dir}” (${describeInvalidResolution(answer.invalid)}), so the grant was denied. ` +
          `Valid resolutions are "allow", "deny", "always", "always-project", ` +
          `{ decision: "deny", feedback }, or { decision: "abort" }.`,
      });
    }
    if (answer.decision === "allow" || answer.decision === "always" || answer.decision === "always-project") {
      await expandWritablePath(host, dir);
      if (answer.decision === "always" || answer.decision === "always-project") {
        await opts.onPersistGrant?.(dir);
      }
      addDeliveryRoot(host, dir);
    } else if (
      answer.decision === "deny" &&
      !answer.abortTurn &&
      answer.feedback !== undefined &&
      answer.feedback.trim().length > 0
    ) {
      host.steerSystem(
        `The user declined to extend the sandbox's writable roots to “${dir}” and ` +
          `instructed: ${answer.feedback.trim()}`,
      );
    }
  }
}

export async function expandWritablePath(
  host: SandboxHost,
  dir: string,
): Promise<string> {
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
  host.config = {
    ...host.config,
    sandbox: {
      ...host.config.sandbox,
      mode: host.config.sandbox?.mode ?? host.sandboxResolution.mode,
      writablePaths: [...host.sandboxResolution.writablePaths],
    },
  };
  host.permissionEngine.setSandbox(host.sandboxResolution, host.cwd);
  // The granted folder is now part of the in-boundary working set too (the
  // boundary policy reads it alongside writable roots).
  host.permissionEngine.addWorkingDirectory(dir);
  if (host.persistentShell) {
    try {
      host.persistentShell.close();
    } catch {
      /* ignore */
    }
    host.persistentShell = host.startPersistentShell();
  }
  // Refresh volatile sessionNotes (sandbox extras) only — writable-path
  // grants must not rewrite the cached stableContext / staticPrefix.
  void host.rebuildSystemPrompt({ scope: "volatile" }).catch(() => undefined);
  return resolve(dir);
}

/**
 * Hot-apply a new sandbox mode to the LIVE session (the host also persists it
 * to the user config so the next session inherits it). Re-resolves the policy,
 * re-wires the permission engine + command-hook sandbox, recomputes the
 * "no OS backend" availability flag, and restarts the persistent shell so the
 * next bash command runs under the new policy. Mirrors the wiring done once in
 * the constructor (and the restart done by {@link expandWritablePath}), so a
 * mid-session switch cannot leave a stale jail behind.
 *
 * This is deliberately the ONLY mutation entry point for the mode — writes go
 * through the same `resolveSandbox` + `setSandbox` path as startup, so there is
 * no second code path that could drift from the real enforcement.
 */
export function setSandboxMode(
  host: SandboxHost,
  mode: ResolvedSandbox["mode"],
): SandboxStatus {
  // Preserve the operator's other sandbox settings (network/writablePaths/
  // fallback); only the mode changes.
  host.config = {
    ...host.config,
    sandbox: { ...host.config.sandbox, mode },
  };
  const priorProxy =
    host.sandboxResolution.networkPolicy.mode === "proxy" && host.sandboxResolution.proxyUrl
      ? { url: host.sandboxResolution.proxyUrl, enforcement: host.sandboxResolution.proxyEnforcement }
      : undefined;
  host.sandboxResolution = resolveSandbox(host.config.sandbox, host.cwd);
  if (priorProxy && host.sandboxResolution.networkPolicy.mode === "proxy") {
    host.sandboxResolution.proxyUrl = priorProxy.url;
    host.sandboxResolution.proxyEnforcement = priorProxy.enforcement;
  }
  host.permissionEngine.setSandbox(host.sandboxResolution, host.cwd);
  if (host.config.hookSandbox !== false) {
    host.hooks.setCommandSandbox(host.sandboxResolution);
  } else {
    host.hooks.setCommandSandbox(undefined);
  }
  // Restart the persistent shell so the next command is (un)jailed per the new
  // policy. A command already in flight keeps its old shell; the switch takes
  // effect from the next bash call — the honest boundary for a live change.
  if (host.persistentShell) {
    try {
      host.persistentShell.close();
    } catch {
      /* ignore */
    }
    host.persistentShell = host.startPersistentShell();
  }
  // Refresh volatile sandbox note in sessionNotes; mode flips stay off the
  // cached stable prefix (delivery/permission already ride `<runtime>`).
  void host.rebuildSystemPrompt({ scope: "volatile" }).catch(() => undefined);
  return getSandboxStatus(host);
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
      ? { readModel: host.sandboxResolution.strictReadModel === true ? "strict" as const : "open" as const }
      : {}),
    network: {
      mode: host.sandboxResolution.networkPolicy.mode,
      enforcement: host.sandboxResolution.proxyEnforcement,
      defaulted: host.sandboxResolution.networkPolicy.defaulted,
      allowCount: host.sandboxResolution.networkPolicy.allow.length,
    },
    openings: {
      readable: [...(host.sandboxResolution.readableRoots ?? [])],
      writable: [...host.sandboxResolution.writablePaths],
    },
    reason: unavailable ? buildSandboxUnavailable() : undefined,
  };
}

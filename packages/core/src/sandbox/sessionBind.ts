// Sandbox policy session bind: live mode/status, delivery roots, writable-path
// expansion. Permission preset/rules live in `../permissions/sessionBind.js`.

import { resolve } from "node:path";
import type {
  PermissionDecision,
  PermissionResolution,
  PermissionRequest,
} from "../types.js";
import type { PermissionEngine } from "../permissions/permissions.js";
import type { HookEngine } from "../hooks/hooks.js";
import type { CodepilotConfig } from "../types.js";
import type { PersistentShell } from "./persistentShell.js";
import {
  resolveSandbox,
  detectSandboxBackend,
  detectSandboxEnforcement,
  buildSandboxUnavailable,
  addWritableRoot,
  isWriteOutsideSandbox,
  type ResolvedSandbox,
  type SandboxBackend,
  type SandboxUnavailable,
} from "./sandbox.js";
import {
  mergeDeliveryRoots,
} from "../workspace/deliveryRoots.js";
import { persistSandboxWritablePath } from "../session/session-helpers.js";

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
  /** Capabilities the backend cannot enforce (e.g. network-namespace). */
  missing: string[];
  /** Normalized egress posture. `enforcement` distinguishes an OS-enforced
   * proxy from a cooperative environment-variable proxy. */
  network: {
    mode: ResolvedSandbox["networkPolicy"]["mode"];
    enforcement?: "enforced" | "best-effort" | "unavailable";
    defaulted?: boolean;
    allowCount: number;
  };
  reason?: SandboxUnavailable;
}

export type SandboxHost = {
  config: CodepilotConfig;
  sandbox: ResolvedSandbox;
  _sandboxUnavailable: boolean;
  permissions: PermissionEngine;
  persistentShell: PersistentShell | null;
  hooks: HookEngine;
  deliveryRoots: string[];
  cwd: string;
  onPermissionRequest?: (
    req: PermissionRequest,
  ) => Promise<PermissionResolution>;
  steerSystem(text: string): void;
  startPersistentShell(): PersistentShell | null;
  rebuildSystemPrompt(opts?: { scope?: "full" | "volatile" }): Promise<void>;
};

/** Current sandbox policy (read-only view for hosts/tests). */
export function getSandbox(host: SandboxHost): ResolvedSandbox {
  return host.sandbox;
}

/** Add a directory as a task delivery root (session-scoped).
 * Mutates the live array in place so mid-turn ToolContext stays current. */
export function addDeliveryRoot(host: SandboxHost, dir: string): void {
  const merged = mergeDeliveryRoots(host.deliveryRoots, [dir]);
  host.deliveryRoots.length = 0;
  host.deliveryRoots.push(...merged);
  // Keep the permission engine's boundary check in sync — a delivery root is
  // part of the in-boundary working set.
  host.permissions.setDeliveryRoots(host.deliveryRoots);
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
): Promise<void> {
  if (host.sandbox.mode === "off" || host.sandbox.mode === "read-only") return;
  for (const raw of dirs) {
    const dir = resolve(host.cwd, raw);
    // Already writable in the jail → still promote as a delivery root so the
    // model treats it as an in-boundary deliverable target.
    if (!isWriteOutsideSandbox(dir, host.sandbox, host.cwd)) {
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
    // Normalize the resolution. A decline-with-feedback object means "don't
    // widen the jail, but the user left a correction" — there is no
    // tool_result to attach it to here (the sandbox grant is pre-emptive, not
    // a tool call), so surface the feedback to the model as a system notice so
    // its next step sees the instruction. A plain deny stays silent.
    const decision: PermissionDecision | "abort" =
      typeof resolution === "string" ? resolution : resolution.decision;
    if (decision === "allow" || decision === "always" || decision === "always-project") {
      await expandWritablePath(host, dir, {
        persist: decision === "always" || decision === "always-project",
      });
      addDeliveryRoot(host, dir);
    } else if (
      typeof resolution !== "string" &&
      resolution.decision === "deny" &&
      resolution.feedback.trim().length > 0
    ) {
      host.steerSystem(
        `The user declined to extend the sandbox's writable roots to “${dir}” and ` +
          `instructed: ${resolution.feedback.trim()}`,
      );
    }
  }
}

export async function expandWritablePath(
  host: SandboxHost,
  dir: string,
  opts: { persist?: boolean } = {},
): Promise<string> {
  addWritableRoot(host.sandbox, dir);
  host.config = {
    ...host.config,
    sandbox: {
      ...host.config.sandbox,
      mode: host.config.sandbox?.mode ?? host.sandbox.mode,
      writablePaths: [...host.sandbox.writablePaths],
    },
  };
  host.permissions.setSandbox(host.sandbox, host.cwd);
  // The granted folder is now part of the in-boundary working set too (the
  // boundary policy reads it alongside writable roots).
  host.permissions.addWorkingDirectory(dir);
  if (host.persistentShell) {
    try {
      host.persistentShell.close();
    } catch {
      /* ignore */
    }
    host.persistentShell = host.startPersistentShell();
  }
  if (opts.persist) {
    await persistSandboxWritablePath(dir);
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
    host.sandbox.networkPolicy.mode === "proxy" && host.sandbox.proxyUrl
      ? { url: host.sandbox.proxyUrl, enforcement: host.sandbox.proxyEnforcement }
      : undefined;
  host.sandbox = resolveSandbox(host.config.sandbox, host.cwd);
  if (priorProxy && host.sandbox.networkPolicy.mode === "proxy") {
    host.sandbox.proxyUrl = priorProxy.url;
    host.sandbox.proxyEnforcement = priorProxy.enforcement;
  }
  host._sandboxUnavailable =
    host.sandbox.mode !== "off" &&
    detectSandboxBackend() === "none" &&
    host.sandbox.fallback === "deny";
  host.permissions.setSandbox(host.sandbox, host.cwd);
  if (host.config.hookSandbox !== false) {
    host.hooks.setCommandSandbox(host.sandbox);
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
  const missing = host._sandboxUnavailable ? ["os-sandbox"] : [...probed.missing];
  let enforcement = host._sandboxUnavailable ? "unavailable" : probed.enforcement;
  if (
    host.sandbox.networkPolicy.mode === "proxy" &&
    (host.sandbox.proxyEnforcement === "best-effort" || host.sandbox.proxyEnforcement === "unavailable") &&
    !missing.includes("network-proxy-os-enforcement")
  ) {
    missing.push("network-proxy-os-enforcement");
    if (enforcement === "full") enforcement = "partial";
  }
  return {
    mode: host.sandbox.mode,
    unavailable: host._sandboxUnavailable,
    backend: probed.backend,
    enforcement,
    missing,
    network: {
      mode: host.sandbox.networkPolicy.mode,
      enforcement: host.sandbox.proxyEnforcement,
      defaulted: host.sandbox.networkPolicy.defaulted,
      allowCount: host.sandbox.networkPolicy.allow.length,
    },
    reason: host._sandboxUnavailable ? buildSandboxUnavailable() : undefined,
  };
}

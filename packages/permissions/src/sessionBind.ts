// Permission mode / preset / saved-rules session bind. Sandbox policy APIs
// live in `@codepilot/sandbox/sessionBind.js`; {@link setPreset} composes both.

import type { PermissionMode, PermissionPresetName } from "@codepilot/contracts/modes.js";
import type { PermissionProfile } from "@codepilot/contracts/permissions.js";
import { PERMISSION_PRESETS } from "@codepilot/contracts/modes.js";
import { checkDangerousCommand } from "@codepilot/sandbox/sandbox.js";
import { type SandboxHost, type SandboxStatus, setSandboxMode, getSandboxStatus } from "@codepilot/sandbox/sessionBind.js";
import { isSandboxEscalation } from "./bashRules.js";
import { parseCommand } from "./commandSafety.js";
import type { PermissionEngine } from "./permissionEngine.js";
import { resolvePermissionProfile } from "./permissionProfile.js";

/** Host view for permission wiring: same shape as SandboxHost but with the
 * full engine exposed — the sandbox-side consumer interface is intentionally
 * narrow, permission composition needs the real thing. Field covariance keeps
 * every PermissionHost assignable to SandboxHost. */
export type PermissionHost = Omit<SandboxHost, "permissionEngine"> & {
  permissionEngine: PermissionEngine;
};

/**
 * Hot-apply a new permission mode to the LIVE session. The engine reads its
 * mode at every preflight, so this takes effect from the next tool call. Also
 * updates `config.permissionMode` so anything that re-derives from config
 * (e.g. a system-prompt rebuild) sees the new posture. Returns the applied
 * mode. This is the permission-side counterpart of {@link setSandboxMode}.
 */
export function setPermissionMode(host: PermissionHost, mode: PermissionMode): PermissionMode {
  host.setConfig({ ...host.config, permissionMode: mode });
  host.permissionEngine.setMode(mode);
  // Refresh volatile `<runtime>permission:` for the next turn — do not
  // re-snapshot git/memory into the cached stableContext.
  void host.rebuildSystemPrompt({ scope: "volatile" }).catch(() => undefined);
  return mode;
}

/** Active permission mode. */
export function getPermissionMode(host: PermissionHost): PermissionMode {
  return host.permissionEngine.getMode();
}

/**
 * Apply a named permission preset: a single switch that sets BOTH the
 * permission mode and the sandbox mode. Composes the two existing live
 * switches ({@link setPermissionMode} + {@link setSandboxMode}) so a preset
 * can never drift from the real enforcement. Returns the resolved posture.
 * The host is responsible for persisting the choice if it wants it to
 * survive the session (the sandbox half already persists via the
 * `config/setSandbox` RPC path when driven through the server).
 */
export function setPreset(
  host: PermissionHost,
  name: PermissionPresetName,
): {
  preset: PermissionPresetName;
  permissionMode: PermissionMode;
  sandbox: SandboxStatus;
} {
  const spec = PERMISSION_PRESETS[name];
  setPermissionMode(host, spec.permissionMode);
  const sandbox = setSandboxMode(host, spec.sandbox);
  return { preset: name, permissionMode: spec.permissionMode, sandbox };
}

/** Unified cross-client explanation view of the live execution posture.
 * Derived from the same permission engine and sandbox status used for
 * enforcement; this is descriptive only and never grants authority. */
export function getPermissionProfile(host: PermissionHost): PermissionProfile {
  const permissionMode = host.permissionEngine.getMode();
  const status = getSandboxStatus(host);
  return resolvePermissionProfile({
    permissionMode,
    sandbox: host.sandboxResolution,
    backend: status.backend,
    enforcement: status.enforcement,
    missing: status.missing,
    ignoringPersistedAllows: host.permissionEngine.isIgnoringPersistedAllows(),
    classifierActive: permissionMode === "auto",
  });
}

/** Active permission rules (session + config), for UI display. */
export function getPermissionRules(host: PermissionHost) {
  return host.permissionEngine.rules();
}

/** True when the active model is high-risk and persisted allow rules are being
 * ignored during matching (deny / ask + floors still apply). Lets a UI surface
 * a "saved allow rules bypassed" badge so the stricter posture is visible. */
export function isIgnoringPersistedAllows(host: PermissionHost): boolean {
  return host.permissionEngine.isIgnoringPersistedAllows();
}

/** Live session-scoped rule snapshot (in-memory, never persisted): session
 * allow/ask/deny grants plus escalation-scoped grants. For the rules-visibility
 * surface — the repo/user files do not contain these. */
export function getSessionRuleSnapshot(host: PermissionHost) {
  return {
    ...host.permissionEngine.sessionRuleSnapshot(),
    escalation: host.permissionEngine.sessionEscalationSnapshot(),
  };
}

/** Persisted permission rules by scope (repo / user), for the saved-rule
 * management surface. Reads the config files directly — the on-disk source of
 * truth for durable rules — not the in-memory merged set. */
export async function listSavedPermissionRules(host: PermissionHost, scope: "repo" | "user" = "repo") {
  const { listPersistedRules } = await import("./permissions.js");
  return listPersistedRules(host.cwd, scope);
}

/** Add a persisted permission rule in a scope and hot-apply it to the live
 * engine (so it takes effect this session and unlocks any pending prompt it
 * covers). Returns the config path written. */
export async function addSavedPermissionRule(
  host: PermissionHost,
  rule: string,
  effect: "allow" | "ask" | "deny",
  scope: "repo" | "user" = "repo",
): Promise<string> {
  const { persistRule } = await import("./permissions.js");
  const path = await persistRule(host.cwd, rule, effect, scope);
  host.permissionEngine.addConfigRule(rule, effect);
  return path;
}

/** Remove a persisted permission rule from a scope and hot-apply the removal
 * to the live engine. Returns true when a rule was removed. */
export async function removeSavedPermissionRule(
  host: PermissionHost,
  rule: string,
  effect: "allow" | "ask" | "deny",
  scope: "repo" | "user" = "repo",
): Promise<boolean> {
  const { removePersistedRule } = await import("./permissions.js");
  const removed = await removePersistedRule(host.cwd, rule, effect, scope);
  if (removed) host.permissionEngine.removeConfigRule(rule, effect);
  return removed;
}

export type UnlockHost = {
  pendingPermissionWaiters: ReadonlyMap<
    string,
    {
      tool: import("@codepilot/contracts/toolDescriptor.js").ToolPermissionDescriptor;
      input: unknown;
      resolve: (r: import("@codepilot/contracts/permissions.js").PermissionResolution) => void;
    }
  >;
  deletePendingPermissionWaiter(id: string): boolean;
  setPendingAlwaysBasis?(
    basis: { toolName: string; input: unknown; escalation: boolean } | undefined,
  ): void;
  takePendingAlwaysBasis?():
    | { toolName: string; input: unknown; escalation: boolean }
    | undefined;
  permissionEngine: {
    preflight(
      tool: import("@codepilot/contracts/toolDescriptor.js").ToolPermissionDescriptor,
      input: unknown,
    ): "ask" | import("./permissionEngine.js").PermissionCheckResult;
  };
};

function bashCommandOf(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const command = (input as Record<string, unknown>).command;
  return typeof command === "string" && command.trim() ? command.trim() : undefined;
}

function singleProgram(command: string): string | undefined {
  const parsed = parseCommand(command);
  if (parsed.opaque || parsed.segments.length !== 1) return undefined;
  const argv = parsed.invocations[0]?.argv ?? [];
  const prog = argv[0];
  if (!prog) return undefined;
  return prog
    .replace(/\\/g, "/")
    .split("/")
    .pop()!
    .replace(/\.exe$/i, "")
    .toLowerCase();
}

/** A sibling pending bash ask in the same turn is the same family when it is
 * a single non-dangerous command with the same executable and escalation
 * kind (e.g. several `curl ...` approvals). This only settles already-pending
 * sibling prompts; it does not persist a broader rule. */
function siblingBashCovered(
  basis: { toolName: string; input: unknown; escalation: boolean },
  waiter: {
    tool: import("@codepilot/contracts/toolDescriptor.js").ToolPermissionDescriptor;
    input: unknown;
  },
): boolean {
  if (basis.toolName !== "bash" || waiter.tool.name !== "bash") return false;
  const basisCmd = bashCommandOf(basis.input);
  const waiterCmd = bashCommandOf(waiter.input);
  if (!basisCmd || !waiterCmd) return false;
  if (isSandboxEscalation(basis.input) !== isSandboxEscalation(waiter.input) || isSandboxEscalation(waiter.input) !== basis.escalation) return false;
  if (checkDangerousCommand(basisCmd).dangerous || checkDangerousCommand(waiterCmd).dangerous) return false;
  const a = singleProgram(basisCmd);
  const b = singleProgram(waiterCmd);
  return a !== undefined && a === b;
}

/** Re-evaluate pending permission waiters after an always-grant lands: any
 * waiter the new rule now covers resolves immediately instead of waiting for
 * its own prompt. */
export function unlockPendingPermissionsImpl(host: UnlockHost): void {
  const basis = host.takePendingAlwaysBasis?.();
  if (host.pendingPermissionWaiters.size === 0) return;
  for (const [id, w] of Array.from(host.pendingPermissionWaiters)) {
    const check = host.permissionEngine.preflight(w.tool, w.input);
    if ((check !== "ask" && check.decision === "allow") || (basis && siblingBashCovered(basis, w))) {
      host.deletePendingPermissionWaiter(id);
      w.resolve("allow");
    }
  }
}

/**
 * Collaboration mode. Controls which tools the model may call and shapes the
 * system prompt. `chat`: read-only Q&A. `plan`: read-only + `plan`.
 * `agent`: full autonomy (default; all tools).
 */
export type AgentMode = "chat" | "plan" | "agent";

/**
 * How unmatched tool calls are resolved.
 * `ask` (default) / `auto-edit` / `yolo` / `auto` (classifier) / `dont-ask`.
 * Hard floors (dangerous, sensitive paths) always prompt regardless.
 */
export const PERMISSION_MODES = ["ask", "auto-edit", "yolo", "auto", "dont-ask"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** Named permission presets: a single knob that bundles a permission mode with
 * a sandbox mode, so a user can switch overall posture in one step instead of
 * configuring the two dimensions separately. */
export type PermissionPresetName = "safe" | "standard" | "full-access" | "supervised-auto";

/** The (permissionMode, sandboxMode) each preset applies. Sandbox values match
 * `ResolvedSandbox["mode"]`. Kept as data so clients can render a picker and
 * the session can apply a preset through its existing live switches. */
export const PERMISSION_PRESETS: Record<
  PermissionPresetName,
  {
    permissionMode: PermissionMode;
    sandbox: "off" | "workspace-write" | "read-only";
    description: string;
  }
> = {
  // Read-only sandbox + prompt for everything: inspect a repo without risk.
  safe: {
    permissionMode: "ask",
    sandbox: "read-only",
    description: "read-only sandbox, prompt for every tool",
  },
  // The default balance: writes confined to the workspace, prompt for writes.
  standard: {
    permissionMode: "auto-edit",
    sandbox: "workspace-write",
    description: "workspace-write sandbox, auto-approve edits",
  },
  // No sandbox, never prompt: trusted, unattended runs.
  "full-access": {
    permissionMode: "yolo",
    sandbox: "off",
    description: "no sandbox, never prompt (trusted/unattended)",
  },
  // Mostly-unattended with a safety net: a background classifier lets benign
  // calls through and prompts (or denies) risky ones, inside a workspace jail.
  "supervised-auto": {
    permissionMode: "auto",
    sandbox: "workspace-write",
    description: "workspace-write sandbox, classifier auto-approves benign calls and prompts for risky ones",
  },
};

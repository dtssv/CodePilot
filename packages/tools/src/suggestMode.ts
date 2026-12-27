// suggest_mode: let the model propose switching collaboration mode
// (chat/plan/agent). Approval uses the same PermissionCard path as bash/write
// (Allow once / Always allow / Deny). Headless or
// autoAcceptModeSuggestions / an Always grant → accept silently. Reuses the
// existing `mode_request` → setAgentMode flow.

import { z } from "zod";
import type { ToolDef } from "@codepilot/kernel/types.js";

const schema = z.object({
  mode: z
    .enum(["chat", "plan", "agent"])
    .describe("The mode you propose switching to: 'plan' to design before acting, " + "'agent' to execute autonomously, 'chat' for answers without edits."),
  reason: z.string().describe("One short sentence on WHY this mode fits the task better right now " + "(shown on the permission approval card)."),
});

export interface SuggestModeTool extends ToolDef<typeof schema> {
  /** Wired by the session: current collaboration mode (skip no-op suggestions). */
  currentMode?: (() => "chat" | "plan" | "agent") | undefined;
}

export const suggestModeTool: SuggestModeTool = {
  name: "suggest_mode",
  exposure: "deferred",
  description:
    "Propose switching collaboration mode (chat|plan|agent). The user approves via the " +
    "same permission card as tool runs (Allow once / Always allow / Deny). Call only at a " +
    "real inflection; skip if already in the right mode. If denied, do not re-propose that " +
    "same target until they ask.",
  inputSchema: schema,
  // Read-tier for mode filtering, but PermissionEngine special-cases this name
  // to always ask (unless Always / auto-accept / yolo).
  permission: "read",
  permissionDomain: { kind: "content" },
  // Mode switches rewrite the permission/policy posture every concurrent
  // call is running under — a control mutation, never overlapping peers.
  mayOverlap: () => false,
  hasSideEffects: () => true,
  async execute(input, _ctx) {
    const current = (this as SuggestModeTool).currentMode?.();
    if (current && current === input.mode) {
      return { content: `Already in ${input.mode} mode; no switch needed.` };
    }
    // Permission was already granted by the agent loop (or headless auto-allow).
    return makeResult(input.mode, input.reason, true);
  },
};

function makeResult(
  mode: "chat" | "plan" | "agent",
  reason: string,
  approved: boolean,
  rememberAuto = false,
): { content: string; blocks: Array<{ type: "text"; text: string }> } {
  return {
    content: approved ? `Switched to ${mode} mode (${reason}). Continue the task in ${mode} mode.` : `Staying in the current mode.`,
    blocks: [
      {
        type: "text",
        // The agent loop parses this into a `mode_request` event (same channel
        // plan_done uses). `rememberAuto` is set by the permission Always path
        // in the agent loop when persisting auto-accept.
        text: JSON.stringify({
          type: "mode_request",
          mode,
          reason,
          rememberAuto,
        }),
      },
    ],
  };
}

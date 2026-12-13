/**
 * Permission/preset/agent-mode selection commands. Split from commandHandlers.ts.
 */

import type { CommandResult } from "../commands.js";
import type { SlashCommandHost, SlashCommandOutcome } from "./slashTypes.js";
import { PRESET_OPTIONS } from "./types.js";
import type { AgentMode, PermissionPresetName } from "@codepilot/core";

export async function handlePickMode(
  result: Extract<CommandResult, { kind: "pick-mode" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.setSelectOverlay({
    title: "/mode  (permission)",
    current: host.state.permissionMode,
    options: [
      { value: "ask", label: "ask", description: "prompt for every tool" },
      { value: "auto-edit", label: "auto-edit", description: "prompt for writes only" },
      { value: "yolo", label: "yolo", description: "never prompt" },
    ],
    onPick: (mode) => {
      host.setSelectOverlay(null);
      host.applyPermissionMode(mode as "ask" | "auto-edit" | "yolo");
    },
  });
  return { kind: "done" };
}

export async function handleSetMode(
  result: Extract<CommandResult, { kind: "set-mode" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.applyPermissionMode(result.mode);
  return { kind: "done" };
}

export async function handlePickPreset(
  result: Extract<CommandResult, { kind: "pick-preset" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.setSelectOverlay({
    title: "/preset  (permission + sandbox)",
    options: PRESET_OPTIONS,
    onPick: (name) => {
      host.setSelectOverlay(null);
      void host.applyPreset(name as PermissionPresetName);
    },
  });
  return { kind: "done" };
}

export async function handleSetPreset(
  result: Extract<CommandResult, { kind: "set-preset" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  void host.applyPreset(result.name);
  return { kind: "done" };
}

export async function handlePickAgent(
  result: Extract<CommandResult, { kind: "pick-agent" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.setSelectOverlay({
    title: "/agent  (collaboration)",
    current: host.state.agentMode,
    options: [
      { value: "chat", label: "chat", description: "read-only Q&A" },
      { value: "plan", label: "plan", description: "read + plan" },
      { value: "agent", label: "agent", description: "full autonomy" },
    ],
    onPick: (mode) => {
      host.setSelectOverlay(null);
      void host.applyAgentMode(mode as AgentMode);
    },
  });
  return { kind: "done" };
}

export async function handleSetAgentMode(
  result: Extract<CommandResult, { kind: "set-agent-mode" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  await host.applyAgentMode(result.mode);
  return { kind: "done" };
}

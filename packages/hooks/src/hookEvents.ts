// Hook event vocabulary: the event taxonomy, entry shape, per-event result
// types, and the matcher-field table. Pure vocabulary — no execution logic —
// so consumers of hook types never pull in the engine.

import type { HookEventName, HookEntryConfig } from "@codepilot/contracts/hooks.js";
import type { HookEntry, PreHookResult } from "@codepilot/contracts/hooks.js";
export type { HookEntry, PreHookResult } from "@codepilot/contracts/hooks.js";

export type HookEvent = HookEventName;

// The const array is the single source; the compile-time equality below
// fails the typecheck if it ever drifts from the HookEventName union in
// contracts — a display built from this list must never silently omit an
// event a user configured.
const ALL_HOOK_EVENTS_ARRAY = [
  "SessionStart",
  "SessionEnd",
  "Setup",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PostToolBatch",
  "PermissionCheck",
  "SystemPromptSection",
  "PermissionRequest",
  "PermissionDenied",
  "PostPermissionDecision",
  "PreCompact",
  "PostCompact",
  "SubagentStart",
  "SubagentStop",
  "FileChanged",
  "CwdChanged",
  "WorktreeCreate",
  "WorktreeRemove",
  "ModelSwitch",
  "TurnError",
  "Notification",
  "Stop",
] as const satisfies readonly HookEventName[];

/** All events the engine knows about, in a stable order for iteration. */
export const ALL_HOOK_EVENTS: HookEvent[] = [...ALL_HOOK_EVENTS_ARRAY];

type TypeEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time drift gate
const ALL_HOOK_EVENTS_EXHAUSTIVE: TypeEqual<(typeof ALL_HOOK_EVENTS_ARRAY)[number], HookEventName> = true;


export function hookLabel(h: HookEntryConfig): string {
  const handler = h.command ?? h.http ?? h.mcpTool ?? h.prompt ?? h.agent ?? "handler";
  const p = h.provenance;
  if (!p) return handler;
  const origin =
    p.kind === "plugin"
      ? `plugin ${p.name ?? "unknown"}`
      : p.kind === "config"
        ? `config ${p.layer ?? "layer"}`
        : "runtime";
  return `${handler} [${origin}]`;
}


export interface PostHookResult {
 /** Extra text appended to the tool result the model sees. */
  feedback?: string;
 /** Replacement tool-result text. When a PostToolUse hook returns
  * `{"updatedResult":"…"}`, it REPLACES the output the model sees (redaction /
  * sanitization / summarization), unlike `feedback` which only appends. The
  * first hook to return one wins; later hooks run against the rewritten text.
  * Undefined means no hook rewrote the result. */
  updatedResult?: string;
  warnings: string[];
}

export interface UserPromptHookResult {
 /** Allow the prompt through (possibly rewritten). */
  action: "allow" | "block";
 /** Rewritten prompt (only honoured on the first hook that returns one). */
  rewrittenPrompt?: string;
  reason?: string;
  warnings: string[];
}

export interface SimpleHookResult {
  warnings: string[];
}

/**
 * The default matcher field for each event type. Events not listed here
 * match against "*" (i.e. every hook for that event fires).
 */
export const DEFAULT_MATCH_FIELD: Partial<Record<HookEvent, string>> = {
  PreToolUse: "tool",
  PostToolUse: "tool",
  PostToolUseFailure: "tool",
  PermissionRequest: "tool",
  PermissionDenied: "tool",
  PostPermissionDecision: "tool",
  SessionStart: "source",
  PreCompact: "trigger",
  PostCompact: "trigger",
  SubagentStart: "agent_type",
  SubagentStop: "agent_type",
  FileChanged: "path",
  TurnError: "failureKind",
};

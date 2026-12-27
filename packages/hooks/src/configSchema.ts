// Hooks config schemas: hook entries and per-event hook configuration.

import { z } from "zod";

/** Lifecycle hook entry (see hooks.ts). At least one handler type required. */
export const HookEntrySchema = z
  .object({
    matcher: z.string().min(1),
    command: z.string().min(1).optional(),
    http: z.string().min(1).optional(),
    httpHeaders: z.record(z.string(), z.string()).optional(),
    timeout: z.number().int().positive().optional(),
    mcpTool: z.string().min(1).optional(),
    prompt: z.string().min(1).optional(),
    agent: z.string().min(1).optional(),
    failClosed: z.boolean().optional(),
    mode: z.enum(["blocking", "observer"]).optional(),
    tier: z.enum(["managed", "user", "builtin"]).optional(),
    provenance: z
      .object({
        kind: z.enum(["config", "plugin", "runtime"]),
        layer: z.string().min(1).optional(),
        name: z.string().min(1).optional(),
        path: z.string().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((h) => !!(h.command || h.http || h.mcpTool || h.prompt || h.agent), {
    message: "hook entry needs command, http, mcpTool, prompt, or agent",
  });

export const HooksConfigSchema = z
  .object({
    SessionStart: z.array(HookEntrySchema).optional(),
    SessionEnd: z.array(HookEntrySchema).optional(),
    Setup: z.array(HookEntrySchema).optional(),
    UserPromptSubmit: z.array(HookEntrySchema).optional(),
    PreToolUse: z.array(HookEntrySchema).optional(),
    PostToolUse: z.array(HookEntrySchema).optional(),
    PostToolUseFailure: z.array(HookEntrySchema).optional(),
    PermissionCheck: z.array(HookEntrySchema).optional(),
    SystemPromptSection: z.array(HookEntrySchema).optional(),
    PermissionRequest: z.array(HookEntrySchema).optional(),
    PermissionDenied: z.array(HookEntrySchema).optional(),
    PostPermissionDecision: z.array(HookEntrySchema).optional(),
    PreCompact: z.array(HookEntrySchema).optional(),
    PostCompact: z.array(HookEntrySchema).optional(),
    SubagentStart: z.array(HookEntrySchema).optional(),
    SubagentStop: z.array(HookEntrySchema).optional(),
    FileChanged: z.array(HookEntrySchema).optional(),
    CwdChanged: z.array(HookEntrySchema).optional(),
    WorktreeCreate: z.array(HookEntrySchema).optional(),
    PostToolBatch: z.array(HookEntrySchema).optional(),
    WorktreeRemove: z.array(HookEntrySchema).optional(),
    ModelSwitch: z.array(HookEntrySchema).optional(),
    TurnError: z.array(HookEntrySchema).optional(),
    Notification: z.array(HookEntrySchema).optional(),
    Stop: z.array(HookEntrySchema).optional(),
    // Per-event fail-open/fail-closed default (see types.ts HooksConfig.failPolicy).
    failPolicy: z
      .record(
        z.enum([
          "SessionStart",
          "SessionEnd",
          "Setup",
          "UserPromptSubmit",
          "PreToolUse",
          "PostToolUse",
          "PostToolUseFailure",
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
          "PostToolBatch",
          "ModelSwitch",
          "TurnError",
          "Notification",
          "Stop",
        ]),
        z.enum(["open", "closed"]),
      )
      .optional(),
  })
  .strict();

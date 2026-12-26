/**
 * Shared wire-schema primitives: id validation, core-type custom guards, and the
 * enum vocabulary every domain schema composes. wireSchemas.ts re-exports the
 * public surface.
 */

import { z } from "zod";
import { SESSION_ID_PATTERN, ProviderPresetSchema } from "@codepilot/core";
import {
  isWireEvent,
  isWireObject,
  isWireQuestionSpecs,
  isWireUsageInfo,
} from "./wireValidators.js";
import type { AgentMode, QuestionRequest as CoreQuestionRequest, Diagnostic, EngineUpdateInfo, Event, PermissionDecision, PermissionMode, ProviderPreset, ReasoningEffort, RichSessionSummary, ToolInvocationLedgerEntry, UsageInfo } from "@codepilot/core";

/** Session ids name files under ~/.codepilot/sessions — core enforces the same
 * pattern in sessionPaths; reject traversal at the wire boundary too. */
export const SessionId = z.string().regex(SESSION_ID_PATTERN, "invalid session id");

export const SessionIdSchema = SessionId;

/** Passthrough for core session/history event payloads (validated in core). */
export const zEvent = z.custom<Event>(isWireEvent);

export const zUsageInfo = z.custom<UsageInfo>(isWireUsageInfo);

export const zRichSessionSummary = z.custom<RichSessionSummary>(isWireObject);

export const zToolInvocationLedgerEntry = z.custom<ToolInvocationLedgerEntry>(isWireObject);

export const zDiagnostic = z.custom<Diagnostic>(isWireObject);

export const zEngineUpdateInfo = z.custom<EngineUpdateInfo>(isWireObject);

export const zProviderPreset = ProviderPresetSchema as z.ZodType<ProviderPreset>;

export const zQuestionSpecs = z.custom<CoreQuestionRequest["questions"]>(isWireQuestionSpecs);

export const AgentModeSchema = z.enum(["chat", "plan", "agent"]) satisfies z.ZodType<AgentMode>;

export const PermissionModeSchema = z.enum([
  "ask",
  "auto-edit",
  "yolo",
  "auto",
  "dont-ask",
]) satisfies z.ZodType<PermissionMode>;

export const ReasoningEffortSchema = z.enum([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]) satisfies z.ZodType<ReasoningEffort>;

export const PermissionDecisionSchema = z.enum([
  "allow",
  "deny",
  "always",
  "always-project",
  "always-user",
]) satisfies z.ZodType<PermissionDecision>;

export const CopilotAuthStateSchema = z.enum(["idle", "pending", "authorized", "error"]);

export const CompletionKindSchema = z.enum(["file", "dir", "mcp", "git", "skill"]);

export const CommandSourceSchema = z.enum(["builtin", "project", "user", "plugin", "mcp"]);

export const CommandKindSchema = z.enum(["local", "prompt"]);

export const PermissionRuleScopeSchema = z.enum(["repo", "user", "session"]);

export const PermissionRuleEffectSchema = z.enum(["allow", "ask", "deny"]);

export const WorkspaceEntryKindSchema = z.enum(["file", "directory"]);

export const WorkspaceEncodingSchema = z.enum(["utf8", "base64"]);

export const PromptDeliverySchema = z.enum(["auto", "queue", "steer", "interrupt"]);

export const PromptSendDeliveryResultSchema = z.enum(["started", "queued", "steered", "rejected"]);

export const PromptResumeDeliveryResultSchema = z.enum(["started", "queued", "noop"]);

export const ServerChannelSchema = z.literal("engine");

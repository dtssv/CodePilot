/**
 * System/config/auth wire schemas.
 * Split from wireSchemas.ts.
 */

import type { SelectableModel } from "@codepilot/core";
import { z } from "zod";
import { CopilotAuthStateSchema, SessionId, zDiagnostic, zEngineUpdateInfo, zProviderPreset } from "./wireSchemaPrims.js";
import { SelectableModelSchema } from "./wireSchemaValues.js";

export const SystemUpdateCheckResultSchema = z.object({
  engine: zEngineUpdateInfo,
});

export type SystemUpdateCheckResult = z.infer<typeof SystemUpdateCheckResultSchema>;

export const SystemUpdateApplyResultSchema = z.object({
  applied: z.boolean(),
  version: z.string(),
  message: z.string().optional(),
});

export type SystemUpdateApplyResult = z.infer<typeof SystemUpdateApplyResultSchema>;

export const ConfigUpsertProviderParamsSchema = z.object({
  id: z.string(),
  preset: zProviderPreset,
  setActive: z.boolean().optional(),
  sessionId: SessionId.optional(),
});

export type ConfigUpsertProviderParams = z.infer<typeof ConfigUpsertProviderParamsSchema>;

export const ConfigDeleteProviderParamsSchema = z.object({
  id: z.string(),
});

export type ConfigDeleteProviderParams = z.infer<typeof ConfigDeleteProviderParamsSchema>;

export const CopilotAuthSnapshotSchema = z.object({
  state: CopilotAuthStateSchema,
  userCode: z.string().optional(),
  verificationUri: z.string().optional(),
  expiresIn: z.number().optional(),
  error: z.string().optional(),
});

export type CopilotAuthSnapshot = z.infer<typeof CopilotAuthSnapshotSchema>;

export type CopilotAuthState = z.infer<typeof CopilotAuthStateSchema>;

export const CopilotAuthStartParamsSchema = z.object({
  clientId: z.string().optional(),
  providerId: z.string().optional(),
});

export type CopilotAuthStartParams = z.infer<typeof CopilotAuthStartParamsSchema>;

export const ConfigSetImageGenParamsSchema = z
  .object({
    baseURL: z.string().optional(),
    apiKey: z.string().optional(),
    model: z.string().optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .optional();

export const ConfigSetActiveParamsSchema = z.object({
  providerId: z.string(),
  model: z.string().optional(),
  sessionId: SessionId.optional(),
  persist: z.boolean().optional(),
});

export type ConfigSetActiveParams = z.infer<typeof ConfigSetActiveParamsSchema>;

export const BackgroundSubagentJobSchema = z.object({
  sessionId: z.string(),
  parentToolCallId: z.string(),
  index: z.number().int(),
  objective: z.string(),
  runSeq: z.number().int().optional(),
  status: z.enum(["running", "ok", "failed", "interrupted"]),
  startedAt: z.number().optional(),
  updatedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  summary: z.string().optional(),
  steps: z.number().int().optional(),
  live: z.boolean(),
  reconciled: z.boolean().optional(),
});

export type BackgroundSubagentJobWire = z.infer<typeof BackgroundSubagentJobSchema>;

export const DiagnosticsRequestParamsSchema = z.object({
  sessionId: SessionId,
  path: z.string().optional(),
});

export type DiagnosticsRequestParams = z.infer<typeof DiagnosticsRequestParamsSchema>;

export const DiagnosticsRequestResultSchema = z.object({
  diagnostics: z.array(zDiagnostic).optional(),
  files: z
    .array(
      z.object({
        path: z.string(),
        diagnostics: z.array(zDiagnostic),
      }),
    )
    .optional(),
  unavailable: z.boolean().optional(),
});

export type DiagnosticsRequestResult = z.infer<typeof DiagnosticsRequestResultSchema>;

export const ConfigResolveModelTargetParamsSchema = z
  .object({
    cwd: z.string().optional(),
    model: z.string().min(1),
  })
  .strict();

export type ConfigResolveModelTargetParams = z.infer<typeof ConfigResolveModelTargetParamsSchema>;

export const ConfigResolveModelTargetResultSchema = z
  .object({
    model: z.string(),
    providerId: z.string().optional(),
  })
  .passthrough();

export type ConfigResolveModelTargetResult = z.infer<typeof ConfigResolveModelTargetResultSchema>;

export const ConfigSelectableModelsParamsSchema = z.object({ cwd: z.string().optional() }).strict().optional();

export type ConfigSelectableModelsParams = z.infer<typeof ConfigSelectableModelsParamsSchema>;

export const ConfigSelectableModelsResultSchema = z.object({ models: z.array(SelectableModelSchema) }).passthrough();

export type ConfigSelectableModelsResult = { models: SelectableModel[] };

export const ConfigStartupNoticesResultSchema = z
  .object({
    network: z.string().optional(),
    secretStorage: z.string().optional(),
  })
  .passthrough();

export type ConfigStartupNoticesResult = z.infer<typeof ConfigStartupNoticesResultSchema>;

export const ChatGptAuthSnapshotSchema = z
  .object({
    state: CopilotAuthStateSchema,
    url: z.string().optional(),
    error: z.string().optional(),
  })
  .passthrough();

export type ChatGptAuthSnapshot = z.infer<typeof ChatGptAuthSnapshotSchema>;

export const ProviderChatGptAuthSubmitParamsSchema = z.object({ input: z.string() }).strict();

export type ProviderChatGptAuthSubmitParams = z.infer<typeof ProviderChatGptAuthSubmitParamsSchema>;

export const McpExposureSchema = z.enum(["direct", "codemode", "deferred", "hidden"]);

export type McpExposure = z.infer<typeof McpExposureSchema>;

export const McpResolveToolExposureParamsSchema = z
  .object({
    serverExposure: McpExposureSchema.optional(),
    toolExposure: z.record(z.string(), McpExposureSchema).optional(),
    tool: z.string().min(1),
  })
  .strict();

export type McpResolveToolExposureParams = z.infer<typeof McpResolveToolExposureParamsSchema>;

export const McpResolveToolExposureResultSchema = z.object({ exposure: McpExposureSchema }).passthrough();

export type McpResolveToolExposureResult = z.infer<typeof McpResolveToolExposureResultSchema>;

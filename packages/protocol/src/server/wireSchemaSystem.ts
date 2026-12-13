/**
 * System/config/auth wire schemas.
 * Split from wireSchemas.ts.
 */

import { z } from "zod";
import { CopilotAuthStateSchema, SessionId, zDiagnostic, zEngineUpdateInfo, zProviderPreset } from "./wireSchemaPrims.js";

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

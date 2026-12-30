// Models, providers, and capabilities config schemas: alias targets, modality/capability vocabulary, provider presets.

import { z } from "zod";

/** Names we allow as a model alias target — see `ModelsConfig`. */
const ModelAliasTargetSchema = z.string().min(1);

import { PROVIDER_NAMES } from "@codepilot/contracts/provider.js";
import { REASONING_EFFORT_CHOICES } from "./reasoningEffort.js";

/** Aliases resolve short names to a fully-qualified model id. */
export const ModelsConfigSchema = z
  .object({
    aliases: z.record(z.string().min(1), ModelAliasTargetSchema).optional(),
  })
  .strict();

/** Input modalities a model advertises (from `/models` or user edit). */
export const ModelModalitySchema = z.enum(["text", "image", "audio", "video"]);

/** Default user context budget when `/models` does not report a window. */
export { DEFAULT_MODEL_CONTEXT_WINDOW } from "@codepilot/contracts/modelCapabilities.js";
export { DEFAULT_MODEL_MAX_OUTPUT_TOKENS } from "@codepilot/contracts/modelCapabilities.js";

/** Default max output tokens when `/models` does not report one. */

/** Per-model context / modality settings stored on a provider preset.
 * `contextWindowMax` is the provider-reported ceiling (often omitted);
 * `contextWindow` is the user-effective budget (≤ max when set).
 * Optional `reasoningEffortChoices` overrides id heuristics for the effort UI. */
export const ModelCapabilitiesSchema = z
  .object({
    contextWindowMax: z.number().int().positive().optional(),
    contextWindow: z.number().int().positive().optional(),
    modalities: z.array(ModelModalitySchema).min(1),
    maxOutputTokens: z.number().int().positive().optional(),
    reasoningEffortChoices: z.array(z.enum(REASONING_EFFORT_CHOICES)).optional(),
    reasoningReplay: z.enum(["full", "signed", "encrypted", "current-turn"]).optional(),
    truncationPolicy: z
      .object({
        toolResults: z
          .object({
            unit: z.enum(["chars", "tokens"]),
            budget: z.number().int().positive(),
            maxResult: z.number().int().positive().optional(),
            omission: z.enum(["middle", "tail"]).optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    retryBudget: z
      .object({
        streamAttempts: z.number().int().min(1).max(100).optional(),
        unreachableRetries: z.number().int().min(0).max(100).optional(),
        timeoutRetries: z.number().int().min(0).max(20).optional(),
      })
      .strict()
      .optional(),
    autoCompactScope: z
      .object({
        triggerTokens: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    instructionsRef: z.string().min(1).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.contextWindowMax !== undefined && val.contextWindow !== undefined && val.contextWindow > val.contextWindowMax) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `contextWindow (${val.contextWindow}) cannot exceed contextWindowMax (${val.contextWindowMax})`,
        path: ["contextWindow"],
      });
    }
  });

/** A named provider preset — switching to it is just `useProvider("work")`. */
export const ProviderPresetSchema = z
  .object({
    provider: z.enum(PROVIDER_NAMES),
    /** Human label shown in pickers (falls back to the map key). */
    displayName: z.string().min(1).optional(),
    baseURL: z.string().min(1).optional(),
    apiKey: z.string().optional(),
    model: z.string().min(1).optional(),
    smallModel: z.string().min(1).optional(),
    /** Azure OpenAI api-version (only used when provider is "azure"). */
    azureApiVersion: z.string().min(1).optional(),
    /** OpenAI API dialect (only used when provider is "openai"). */
    apiStyle: z.enum(["chat", "responses"]).optional(),
    /** Bedrock wire: OpenAI-compatible (default) or native Messages API. */
    bedrockApi: z.enum(["openai", "messages"]).optional(),
    /** Extra HTTP headers merged into every provider request (gateways needing
     * Referer / custom auth). Provider auth headers still win on collision. */
    headers: z.record(z.string(), z.string()).optional(),
    /** Models offered in the picker for this preset. */
    models: z.array(z.string().min(1)).optional(),
    /** Per-model context ceiling + modalities (from `/models` fetch, user-editable). */
    modelCapabilities: z.record(z.string().min(1), ModelCapabilitiesSchema).optional(),
  })
  .strict();

export const ProvidersConfigSchema = z.record(z.string().min(1), ProviderPresetSchema).optional();

// ---------------------------------------------------------------------------
// Model gateway
// ---------------------------------------------------------------------------

export type ModelsConfig = z.infer<typeof ModelsConfigSchema>;
export type ModelModality = z.infer<typeof ModelModalitySchema>;
export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;
export type ProviderPreset = z.infer<typeof ProviderPresetSchema>;
export type ProvidersConfig = Record<string, ProviderPreset>;

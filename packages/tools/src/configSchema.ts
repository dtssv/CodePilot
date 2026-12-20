// Web and media tool service schemas: webfetch, search templates/providers, image/video generation.

import { z } from "zod";

/** web_fetch per-domain allowlist + cache TTL (see types.ts WebFetchConfig). */
export const WebFetchConfigSchema = z
  .object({
    allowedDomains: z.array(z.string().min(1)).optional(),
    blockedDomains: z.array(z.string().min(1)).optional(),
    cacheTtlMinutes: z.number().int().min(0).optional(),
    allowLocal: z.boolean().optional(),
  })
  .strict();

export const CustomSearchTemplateSchema = z
  .object({
    method: z.enum(["GET", "POST"]).optional(),
    url: z.string().min(1),
    headers: z.record(z.string()).optional(),
    body: z.string().optional(),
    resultsPath: z.string().optional(),
    fields: z
      .object({
        title: z.string().optional(),
        url: z.string().optional(),
        snippet: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const WebSearchConfigSchema = z
  .object({
    provider: z.enum(["duckduckgo", "exa", "tavily", "parallel", "firecrawl", "brave", "serper", "google", "custom"]).optional(),
    strategy: z.enum(["free-first", "keyed-first"]).optional(),
    apiKey: z.string().optional(),
    cx: z.string().optional(),
    endpoint: z.string().url().optional(),
    engineId: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    language: z.string().optional(),
    region: z.string().optional(),
    freshness: z.enum(["day", "week", "month", "year"]).optional(),
    allowedDomains: z.array(z.string().min(1)).optional(),
    blockedDomains: z.array(z.string().min(1)).optional(),
    custom: CustomSearchTemplateSchema.optional(),
  })
  .strict();

export const ImageGenConfigSchema = z
  .object({
    baseURL: z.string().optional(),
    apiKey: z.string().optional(),
    model: z.string().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

// Same endpoint shape as images, separate key: video model families differ.
export const VideoGenConfigSchema = ImageGenConfigSchema;

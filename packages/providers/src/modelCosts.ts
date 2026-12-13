/**
 * Per-model USD price catalog (input / output / cache-read per 1M tokens).
 *
 * Data is authoritative from the GitHub catalog (`catalog/model-costs.json`,
 * refreshed once per calendar day); the {@link BUNDLED_MODEL_COSTS} copy below
 * is the offline seed, kept in sync by `test/modelCosts.test.ts`.
 *
 * The models block is a pipeline artifact — regenerate with
 * `corepack pnpm catalog:costs`, never hand-edit; the catalog-consistency
 * gate and the seed-sync test both fail on a one-sided edit.
 *
 * Browser-safe: pure data + glob matching, no `node:` imports.
 */

import { modelGlobMatch } from "./modelGlob.js";

/** One price row. First match wins, so specific globs come first. */
interface ModelCostEntry {
  /** Anchored glob over the model id (`*` / `?`, case-insensitive). */
  match: string;
  /** USD per 1M input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  /** USD per 1M cache-read tokens; defaults to input * 0.1 when omitted. */
  cacheRead?: number;
  /** USD per 1M cache-write tokens; defaults to input * 1.25 when omitted. */
  cacheWrite?: number;
  /** Alternate rates for prompts above {@link longContextThreshold}. */
  longContext?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /** Prompt-size boundary for {@link longContext} (default 200K). */
  longContextThreshold?: number;
}

interface ModelCostDoc {
  version: number;
  updatedAt?: string;
  models: ModelCostEntry[];
}

/**
 * Offline seed, shipped inside the bundle. Kept byte-equal to
 * `catalog/model-costs.json` (enforced by test) so a user who never gets
 * online still sees the same prices.
 */
export const BUNDLED_MODEL_COSTS: ModelCostDoc = {
  version: 1,
  updatedAt: "2026-11-30",
  models: [
    { match: "*gemini-3[.-]1-pro-preview-customtools", input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0.375, longContext: { input: 4, output: 18, cacheRead: 0.4 }, longContextThreshold: 200000 },
    { match: "*dolphin-mistral-24b-venice-edition", input: 0.2, output: 0.9 },
    { match: "*gemini-3[.-]1-flash-image-preview", input: 0.5, output: 3 },
    { match: "*mistral-small-3[.-]1-24b-instruct", input: 0.351, output: 0.555 },
    { match: "*mistral-small-3[.-]2-24b-instruct", input: 0.075, output: 0.2 },
    { match: "*gemini-3[.-]1-flash-lite-preview", input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0.083333 },
    { match: "*mistral-small-24b-instruct-2501", input: 0.05, output: 0.08 },
    { match: "*gemini-3[.-]1-flash-lite-image", input: 0.25, output: 1.5 },
    { match: "*qwen-2[.-]5-coder-32b-instruct", input: 0.66, output: 1 },
    { match: "*muse-spark-1[.-]2-contributor", input: 0.1, output: 0.2, cacheRead: 0.002 },
    { match: "*muse-spark-1[.-]3-contributor", input: 0.1, output: 0.2, cacheRead: 0.002 },
    { match: "*deepseek-v4-flash-vision-exp", input: 0.2156, output: 0.6468, cacheRead: 0.00686 },
    { match: "*qwen3-coder-30b-a3b-instruct", input: 0.07, output: 0.28 },
    { match: "*deepseek-v4[.-]1-flash-1017", input: 0.15, output: 0.6, cacheRead: 0.003 },
    { match: "*mimo-v2[.-]6-pro-ultraspeed", input: 4.35, output: 8.7, cacheRead: 0.036 },
    { match: "*qwen3-30b-a3b-instruct-2507", input: 0.1, output: 0.3, cacheRead: 0.1 },
    { match: "*qwen3-next-80b-a3b-instruct", input: 0.1, output: 1.1, cacheRead: 0.07 },
    { match: "*qwen3-vl-235b-a22b-instruct", input: 0.21, output: 1.9, cacheRead: 0.1 },
    { match: "*ernie-light-dt-1[.-]0-intl", input: 1.13, output: 3.94, cacheRead: 0.113 },
    { match: "*gemini-3-pro-image-preview", input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0.375 },
    { match: "*nemotron-3-super-120b-a12b", input: 0.075, output: 0.4 },
    { match: "*nemotron-3-ultra-550b-a55b", input: 0.5, output: 2.15, cacheRead: 0.1 },
    { match: "*qwen2[.-]5-vl-72b-instruct", input: 0.8, output: 1, cacheRead: 0.4 },
    { match: "*deepseek-v3[.-]1-terminus", input: 0.27, output: 1 },
    { match: "*gemini-2[.-]5-flash-image", input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.083333 },
    { match: "*gemini-2[.-]5-pro-preview", input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0.375, longContext: { input: 2.5, output: 15, cacheRead: 0.25 }, longContextThreshold: 200000 },
    { match: "*gemini-3[.-]1-flash-image", input: 0.5, output: 3 },
    { match: "*gemini-3[.-]1-pro-preview", input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0.375, longContext: { input: 4, output: 18, cacheRead: 0.4 }, longContextThreshold: 200000 },
    { match: "*gemini-nano-banana-2[.-]1", input: 1.5, output: 7.5 },
    { match: "*llama-3[.-]1-70b-instruct", input: 0.72, output: 0.72 },
    { match: "*llama-3[.-]3-70b-instruct", input: 0.59, output: 0.79, cacheRead: 0.295 },
    { match: "*nemotron-3[.-]5-lightning", input: 0.07, output: 0.2, cacheRead: 0.04 },
    { match: "*qwen3-vl-30b-a3b-instruct", input: 0.15, output: 0.6 },
    { match: "*deepseek-v4-flash-latest", input: 0.0456, output: 0.27, cacheRead: 0.035 },
    { match: "*gemini-2[.-]5-flash-lite", input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0.083333 },
    { match: "*gemini-3[.-]1-flash-lite", input: 0.25, output: 1.5, cacheRead: 0.025, cacheWrite: 0.083333 },
    { match: "*gemini-3[.-]5-flash-lite", input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.083333 },
    { match: "*gemini-omni-1[.-]1-flash", input: 1.5, output: 9 },
    { match: "*gemini-omni-1[.-]2-flash", input: 1.5, output: 9 },
    { match: "*grok-4[.-]20-multi-agent", input: 1.25, output: 2.5, cacheRead: 0.2, longContext: { input: 2.5, output: 5, cacheRead: 0.4 }, longContextThreshold: 200000 },
    { match: "*llama-3[.-]1-8b-instruct", input: 0.05, output: 0.08, cacheRead: 0.025 },
    { match: "*llama-3[.-]2-3b-instruct", input: 0.05, output: 0.33 },
    { match: "*nemotron-3[.-]5-super-vl", input: 0.15, output: 0.45, cacheRead: 0.02 },
    { match: "*qwen-2[.-]5-72b-instruct", input: 0.36, output: 0.4 },
    { match: "*qwen3[.-]5-plus-20260420", input: 0.3, output: 1.8, cacheWrite: 0.375, longContext: { input: 0.375, output: 2.25, cacheWrite: 0.46875 }, longContextThreshold: 256000 },
    { match: "*aion-rp-llama-3[.-]1-8b", input: 0.8, output: 1.6 },
    { match: "*glm-5[.-]3-flashx-legal", input: 0.37, output: 1.25, cacheRead: 0.075 },
    { match: "*lingsante-3[.-]1-air-vl", input: 0.06, output: 0.18, cacheRead: 0.012 },
    { match: "*mimo-v2[.-]6-flash-mopd", input: 0.5, output: 1, cacheRead: 0.05 },
    { match: "*nemotron-3-nano-30b-a3b", input: 0.06, output: 0.24, cacheRead: 0.012 },
    { match: "*qwen3[.-]8-2[.-]4t-a95b", input: 2, output: 6, cacheRead: 0.25 },
    { match: "*solar-pro-4-contributor", input: 0.09, output: 0.36, cacheRead: 0.018 },
    { match: "*command-r-plus-08-2024", input: 2.5, output: 10 },
    { match: "*deepseek-v4-flash-0731", input: 0.0456, output: 0.27, cacheRead: 0.035 },
    { match: "*deepseek-v4[.-]1-flash", input: 0.051, output: 0.567, cacheRead: 0.018 },
    { match: "*gemini-3-flash-preview", input: 0.5, output: 3, cacheRead: 0.05, cacheWrite: 0.083333 },
    { match: "*gpt-4o-mini-2024-07-18", input: 0.15, output: 0.6, cacheRead: 0.075 },
    { match: "*mixtral-8x22b-instruct", input: 2, output: 6, cacheRead: 0.2 },
    { match: "*moondream3[.-]1-9b-a2b", input: 0.3, output: 2.5 },
    { match: "*qwen3[.-]5-flash-02-23", input: 0.065, output: 0.26 },
    { match: "*voxtral-small-24b-2507", input: 0.1, output: 0.3, cacheRead: 0.01 },
    { match: "*beam-1[.-]0-501b-a23b", input: 0.3, output: 1, cacheRead: 0.04 },
    { match: "*deepseek-chat-v3-0324", input: 0.25, output: 1 },
    { match: "*deepseek-chat-v3[.-]1", input: 0.25, output: 0.95, cacheRead: 0.13 },
    { match: "*deepseek-flash-latest", input: 0.036, output: 0.5, cacheRead: 0.01 },
    { match: "*deepseek-r1t2-chimera", input: 1, output: 2.625, cacheRead: 0.02 },
    { match: "*gpt-3[.-]5-turbo-0613", input: 1, output: 2 },
    { match: "*gpt-5[.-]1-codex-mini", input: 0.25, output: 2, cacheRead: 0.03 },
    { match: "*gpt-oss-safeguard-20b", input: 0.075, output: 0.3, cacheRead: 0.0375 },
    { match: "*minimax-m3[.-]1-flash", input: 0.15, output: 0.6, cacheRead: 0.015 },
    { match: "*qwen3[.-]5-plus-02-15", input: 0.26, output: 1.56, longContext: { input: 0.325, output: 1.95 }, longContextThreshold: 256000 },
    { match: "*qwen3[.-]8-omni-flash", input: 0.15, output: 0.47, cacheRead: 0.016 },
    { match: "*claude-sonnet-4[.-]5", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, longContext: { input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 }, longContextThreshold: 200000 },
    { match: "*claude-sonnet-4[.-]6", input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    { match: "*claude-sonnet-5[.-]5", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    { match: "*claude-sonnet-latest", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    { match: "*deepseek-v3[.-]2-exp", input: 0.27, output: 0.41 },
    { match: "*deepseek-v4-pro-0813", input: 0.0999, output: 5, cacheRead: 0.0999 },
    { match: "*gpt-3[.-]5-turbo-16k", input: 3, output: 4 },
    { match: "*gpt-5[.-]1-codex-max", input: 1.25, output: 10, cacheRead: 0.125 },
    { match: "*gpt-5[.-]6-terra-pro", input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5, longContext: { input: 4, output: 18, cacheRead: 0.4, cacheWrite: 5 }, longContextThreshold: 272000 },
    { match: "*gpt-6[.-]1-terra-pro", input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25, longContext: { input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }, longContextThreshold: 272000 },
    { match: "*gpt-6[.-]2-astra-pro", input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, longContext: { input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }, longContextThreshold: 272000 },
    { match: "*ling-3[.-]0-flash-vl", input: 0.06, output: 0.18, cacheRead: 0.012 },
    { match: "*lyria-3-clip-preview", input: 0, output: 0 },
    { match: "*qwen3-235b-a22b-2507", input: 0.14, output: 0.8, cacheRead: 0.05 },
    { match: "*qwen3-vl-8b-instruct", input: 0.25, output: 0.75, cacheRead: 0.12 },
    { match: "*qwen3[.-]5-122b-a10b", input: 0.26, output: 2.08 },
    { match: "*qwen3[.-]5-397b-a17b", input: 0.5, output: 3.6, cacheRead: 0.3 },
    { match: "*qwen3[.-]8-max-prime", input: 4, output: 12, cacheRead: 0.5 },
    { match: "*ternary-bonsai-2-27b", input: 0.075, output: 0.5, cacheRead: 0.0375 },
    { match: "*claude-fable-5[.-]1", input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5 },
    { match: "*claude-fable-5[.-]2", input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
    { match: "*claude-fable-latest", input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
    { match: "*claude-haiku-4[.-]5", input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    { match: "*claude-haiku-5[.-]5", input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, longContext: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }, longContextThreshold: 100000 },
    { match: "*claude-haiku-latest", input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, longContext: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }, longContextThreshold: 100000 },
    { match: "*command-r7b-12-2024", input: 0.0375, output: 0.15 },
    { match: "*cydonia-24b-v4[.-]1", input: 0.3, output: 0.5, cacheRead: 0.15 },
    { match: "*deepseek-pro-latest", input: 0.0999, output: 5, cacheRead: 0.0999 },
    { match: "*gemini-2[.-]5-flash", input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.083333 },
    { match: "*gemini-3[.-]5-flash", input: 1.5, output: 9, cacheRead: 0.15, cacheWrite: 0.083333 },
    { match: "*gemini-3[.-]6-flash", input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.041667 },
    { match: "*gemini-3[.-]7-flash", input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0.041667 },
    { match: "*gemini-3[.-]8-flash", input: 0.825, output: 4.125, cacheRead: 0.0825, cacheWrite: 0.041667 },
    { match: "*gemini-flash-latest", input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0.083333 },
    { match: "*gpt-5[.-]6-luna-pro", input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25, longContext: { input: 0.4, output: 1.8, cacheRead: 0.04, cacheWrite: 0.5 }, longContextThreshold: 272000 },
    { match: "*l3[.-]1-euryale-70b", input: 0.85, output: 0.85 },
    { match: "*lyria-3-pro-preview", input: 0, output: 0 },
    { match: "*perceptron-mk1[.-]5", input: 0.15, output: 1.5 },
    { match: "*qwen3[.-]8-max-0902", input: 2, output: 6, cacheRead: 0.25 },
    { match: "*schematron-v2-small", input: 0.05, output: 0.23, cacheRead: 0.05 },
    { match: "*schematron-v2-turbo", input: 0.03, output: 0.15, cacheRead: 0.03 },
    { match: "*sonar-deep-research", input: 2, output: 8 },
    { match: "*sonar-reasoning-pro", input: 2, output: 8 },
    { match: "*ternary-bonsai-2-9b", input: 0.08, output: 0.13, cacheRead: 0.04 },
    { match: "*claude-opus-4[.-]1", input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
    { match: "*claude-opus-4[.-]5", input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    { match: "*claude-opus-4[.-]6", input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    { match: "*claude-opus-4[.-]7", input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    { match: "*claude-opus-4[.-]8", input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    { match: "*claude-opus-5[.-]5", input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    { match: "*claude-opus-latest", input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    { match: "*gemini-3-pro-image", input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0.375 },
    { match: "*gemma-4-26b-a4b-it", input: 0.09, output: 0.3, cacheRead: 0.05 },
    { match: "*gpt-5[.-]4-image-2", input: 8, output: 15, cacheRead: 2 },
    { match: "*gpt-5[.-]6-sol-pro", input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5, longContext: { input: 8, output: 30, cacheRead: 0.8, cacheWrite: 10 }, longContextThreshold: 272000 },
    { match: "*gpt-6[.-]1-sol-pro", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, longContext: { input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }, longContextThreshold: 272000 },
    { match: "*gpt-6[.-]2-sol-pro", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, longContext: { input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }, longContextThreshold: 272000 },
    { match: "*lfm-2[.-]5-24b-a2b", input: 0.05, output: 0.7, cacheRead: 0.025 },
    { match: "*mimo-v2[.-]6-flash", input: 0.14, output: 0.28, cacheRead: 0.0028 },
    { match: "*ministral-14b-2512", input: 0.2, output: 0.2, cacheRead: 0.02 },
    { match: "*mistral-large-2407", input: 2, output: 6, cacheRead: 0.2 },
    { match: "*mistral-large-2512", input: 0.5, output: 1.5, cacheRead: 0.05 },
    { match: "*mistral-medium-3-5", input: 1.5, output: 7.5 },
    { match: "*mistral-small-2603", input: 0.15, output: 0.6, cacheRead: 0.015 },
    { match: "*moondream3-preview", input: 0.3, output: 2.5 },
    { match: "*pixtral-large-2502", input: 2, output: 6 },
    { match: "*qwen3[.-]5-35b-a3b", input: 0.14, output: 1, cacheRead: 0.05 },
    { match: "*qwen3[.-]6-35b-a3b", input: 0.1, output: 0.89, cacheRead: 0.035 },
    { match: "*ripple-65b-preview", input: 0.1, output: 0.3, cacheRead: 0.025 },
    { match: "*command-r-08-2024", input: 0.15, output: 0.6 },
    { match: "*deepseek-v4-flash", input: 0.09, output: 0.18, cacheRead: 0.018 },
    { match: "*gemini-2[.-]5-pro", input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0.375, longContext: { input: 2.5, output: 15, cacheRead: 0.25 }, longContextThreshold: 200000 },
    { match: "*gemini-4-hydrogen", input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0.083333 },
    { match: "*gemini-pro-latest", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0.1875 },
    { match: "*glm-5[.-]3-flashx", input: 0.37, output: 1.25, cacheRead: 0.075 },
    { match: "*gpt-4o-2024-05-13", input: 5, output: 15 },
    { match: "*gpt-4o-2024-08-06", input: 2.5, output: 10, cacheRead: 1.25 },
    { match: "*gpt-4o-2024-11-20", input: 2.5, output: 10, cacheRead: 1.25 },
    { match: "*granite-4[.-]2-8b", input: 0.06, output: 0.15, cacheRead: 0.015 },
    { match: "*kimi-k2[.-]7-code", input: 0.6, output: 3, cacheRead: 0.12 },
    { match: "*ling-3[.-]0-flash", input: 0.021, output: 0.063, cacheRead: 0.0042 },
    { match: "*ling-3[.-]1-flash", input: 0.075, output: 0.225, cacheRead: 0.015 },
    { match: "*ling-3[.-]2-flash", input: 0.3, output: 0.9, cacheRead: 0.06 },
    { match: "*llama-guard-4-12b", input: 0.18, output: 0.18 },
    { match: "*midm-k-3[.-]0-pro", input: 0.2, output: 0.8, cacheRead: 0.04 },
    { match: "*ministral-3b-2512", input: 0.1, output: 0.1, cacheRead: 0.01 },
    { match: "*ministral-8b-2512", input: 0.15, output: 0.15, cacheRead: 0.015 },
    { match: "*mistral-large-4-0", input: 0.7, output: 2.1, cacheRead: 0.07 },
    { match: "*muse-spark-1[.-]1", input: 1.25, output: 4.25, cacheRead: 0.15 },
    { match: "*muse-spark-1[.-]2", input: 1.25, output: 4.25, cacheRead: 0.15 },
    { match: "*muse-spark-1[.-]3", input: 1.25, output: 4.25, cacheRead: 0.15 },
    { match: "*qwen3-coder-flash", input: 0.195, output: 0.975, cacheRead: 0.039, cacheWrite: 0.24375, longContext: { input: 0.325, output: 1.625, cacheRead: 0.065, cacheWrite: 0.40625 }, longContextThreshold: 32000 },
    { match: "*remm-slerp-l2-13b", input: 0.3, output: 0.5, cacheRead: 0.2 },
    { match: "*step-3[.-]7-flash", input: 0.2, output: 1.15, cacheRead: 0.04 },
    { match: "*ui-tars-1[.-]5-7b", input: 0.1, output: 0.2, cacheRead: 0.1 },
    { match: "*aion-3[.-]0-mini", input: 0.7, output: 1.4, cacheRead: 0.18 },
    { match: "*aion-3[.-]5-mini", input: 0.7, output: 1.4, cacheRead: 0.18 },
    { match: "*deepseek-r1-0528", input: 0.5, output: 2.18 },
    { match: "*deepseek-v3[.-]2", input: 0.26, output: 0.38, cacheRead: 0.13 },
    { match: "*glm-4[.-]7-flash", input: 0.0605, output: 0.4 },
    { match: "*glm-5[.-]3-flash", input: 0.0356, output: 0.0815, cacheRead: 0.03 },
    { match: "*glm-5[.-]3-prime", input: 1.68, output: 5.28, cacheRead: 0.336 },
    { match: "*glm-flash-latest", input: 0.0356, output: 0.0815, cacheRead: 0.03 },
    { match: "*gpt-5-image-mini", input: 2.5, output: 2, cacheRead: 0.25 },
    { match: "*gpt-5[.-]1-codex", input: 1.25, output: 10, cacheRead: 0.13 },
    { match: "*gpt-5[.-]2-codex", input: 1.75, output: 14, cacheRead: 0.175 },
    { match: "*gpt-5[.-]3-codex", input: 1.75, output: 14, cacheRead: 0.175 },
    { match: "*gpt-5[.-]6-terra", input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5, longContext: { input: 4, output: 18, cacheRead: 0.4, cacheWrite: 5 }, longContextThreshold: 272000 },
    { match: "*gpt-6[.-]1-terra", input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25, longContext: { input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }, longContextThreshold: 272000 },
    { match: "*gpt-6[.-]2-astra", input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, longContext: { input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }, longContextThreshold: 272000 },
    { match: "*gpt-astra-latest", input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, longContext: { input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }, longContextThreshold: 272000 },
    { match: "*gpt-terra-latest", input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25, longContext: { input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }, longContextThreshold: 272000 },
    { match: "*kimi-k3[.-]1-pro", input: 0.253, output: 8.8, cacheRead: 0.18 },
    { match: "*llama-4-maverick", input: 0.35, output: 1, cacheRead: 0.17 },
    { match: "*mimo-v2[.-]6-pro", input: 0.435, output: 0.87, cacheRead: 0.0036 },
    { match: "*muse-glimmer-30b", input: 0.3, output: 1.2, cacheRead: 0.04 },
    { match: "*nex-n2[.-]5-mini", input: 0.025, output: 0.1, cacheRead: 0.0025 },
    { match: "*qwen3-coder-next", input: 0.12, output: 0.8, cacheRead: 0.07 },
    { match: "*qwen3[.-]6-flash", input: 0.1875, output: 1.125, cacheWrite: 0.234375, longContext: { input: 0.75, output: 3, cacheWrite: 0.9375 }, longContextThreshold: 256000 },
    { match: "*qwen3[.-]7-flash", input: 0.03, output: 0.13, cacheRead: 0.006, cacheWrite: 0.038, longContext: { input: 0.1, output: 0.4, cacheRead: 0.02, cacheWrite: 0.125 }, longContextThreshold: 32000 },
    { match: "*qwen3[.-]8-flash", input: 0.15, output: 0.47, cacheRead: 0.016 },
    { match: "*seed-2[.-]0-lite", input: 0.25, output: 2, longContext: { input: 0.5, output: 4 }, longContextThreshold: 128000 },
    { match: "*seed-2[.-]0-mini", input: 0.1, output: 0.4, longContext: { input: 0.2, output: 0.8 }, longContextThreshold: 128000 },
    { match: "*sonar-pro-search", input: 3, output: 15 },
    { match: "*claude-sonnet-5", input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    { match: "*deepseek-v4-pro", input: 0.87725, output: 1.5069, cacheRead: 0.2 },
    { match: "*gemini-4-carbon", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0.1875 },
    { match: "*gpt-4[.-]1-mini", input: 0.4, output: 1.6, cacheRead: 0.1 },
    { match: "*gpt-4[.-]1-nano", input: 0.1, output: 0.4, cacheRead: 0.03 },
    { match: "*gpt-5[.-]2-chat", input: 1.75, output: 14, cacheRead: 0.175 },
    { match: "*gpt-5[.-]4-mini", input: 0.75, output: 4.5, cacheRead: 0.075 },
    { match: "*gpt-5[.-]4-nano", input: 0.2, output: 1.25, cacheRead: 0.02 },
    { match: "*gpt-5[.-]6-luna", input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25, longContext: { input: 0.4, output: 1.8, cacheRead: 0.04, cacheWrite: 0.5 }, longContextThreshold: 272000 },
    { match: "*gpt-6-astra-pro", input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, longContext: { input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }, longContextThreshold: 272000 },
    { match: "*gpt-chat-latest", input: 5, output: 30, cacheRead: 0.5 },
    { match: "*gpt-luna-latest", input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, longContext: { input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }, longContextThreshold: 272000 },
    { match: "*gpt-mini-latest", input: 0.75, output: 4.5, cacheRead: 0.075 },
    { match: "*inkling-2-small", input: 0.15, output: 0.5, cacheRead: 0.03 },
    { match: "*minimax-m2[.-]5", input: 0.3, output: 1.2, cacheRead: 0.06 },
    { match: "*minimax-m2[.-]7", input: 0.6, output: 1.8 },
    { match: "*muse-spark-open", input: 1.25, output: 4.25, cacheRead: 0.15 },
    { match: "*mythomax-l2-13b", input: 0.3, output: 0.5, cacheRead: 0.2 },
    { match: "*nex-n2[.-]5-pro", input: 0.075, output: 0.25, cacheRead: 0.015 },
    { match: "*nova-premier-v1", input: 2.5, output: 12.5, cacheRead: 0.625 },
    { match: "*qwen3[.-]6-plus", input: 0.325, output: 1.95, cacheWrite: 0.40625, longContext: { input: 1.3, output: 3.9, cacheWrite: 1.625 }, longContextThreshold: 256000 },
    { match: "*qwen3[.-]7-plus", input: 0.32, output: 1.28, cacheRead: 0.064, cacheWrite: 0.4, longContext: { input: 0.96, output: 3.84, cacheRead: 0.192, cacheWrite: 1.2 }, longContextThreshold: 256000 },
    { match: "*claude-fable-5", input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
    { match: "*codestral-2508", input: 0.3, output: 0.9, cacheRead: 0.03 },
    { match: "*command-a-plus", input: 0.3, output: 1.5, cacheRead: 0.15 },
    { match: "*gemini-4-argon", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0.1875 },
    { match: "*gemma-2-27b-it", input: 0.65, output: 0.65 },
    { match: "*gemma-3-12b-it", input: 0.05, output: 0.15 },
    { match: "*gemma-3-27b-it", input: 0.08, output: 0.16 },
    { match: "*gemma-4-31b-it", input: 0.2, output: 0.4 },
    { match: "*glm-4[.-]5-air", input: 0.2, output: 1.1, cacheRead: 0.03 },
    { match: "*gpt-5[.-]2-pro", input: 21, output: 168 },
    { match: "*gpt-5[.-]4-pro", input: 30, output: 180, longContext: { input: 60, output: 270 }, longContextThreshold: 272000 },
    { match: "*gpt-5[.-]5-pro", input: 30, output: 180, longContext: { input: 60, output: 270 }, longContextThreshold: 272000 },
    { match: "*gpt-5[.-]6-sol", input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5, longContext: { input: 8, output: 30, cacheRead: 0.8, cacheWrite: 10 }, longContextThreshold: 272000 },
    { match: "*gpt-6-luna-pro", input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, longContext: { input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }, longContextThreshold: 272000 },
    { match: "*gpt-6[.-]1-sol", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, longContext: { input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }, longContextThreshold: 272000 },
    { match: "*gpt-6[.-]2-sol", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, longContext: { input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }, longContextThreshold: 272000 },
    { match: "*gpt-audio-mini", input: 0.6, output: 2.4 },
    { match: "*gpt-sol-latest", input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, longContext: { input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }, longContextThreshold: 272000 },
    { match: "*hy-mt2-1[.-]8b", input: 0.044, output: 0.177 },
    { match: "*hy-mt2-30b-a3b", input: 0.074, output: 0.295 },
    { match: "*inkling-2-mini", input: 0.06, output: 0.24, cacheRead: 0.012 },
    { match: "*morph-v3-large", input: 0.9, output: 1.9 },
    { match: "*nova-2-lite-v1", input: 0.3, output: 2.5 },
    { match: "*perceptron-mk1", input: 0.15, output: 1.5 },
    { match: "*qwen3[.-]5-27b", input: 0.26, output: 2.6 },
    { match: "*qwen3[.-]6-27b", input: 0.32, output: 3.2 },
    { match: "*qwen3[.-]7-max", input: 1.475, output: 4.425, cacheRead: 0.295, cacheWrite: 1.84375 },
    { match: "*qwen3[.-]8-27b", input: 0.06, output: 1.96, cacheRead: 0.059 },
    { match: "*relace-apply-3", input: 0.85, output: 1.25 },
    { match: "*seed-2-1-turbo", input: 0.5, output: 2.5 },
    { match: "*skyfall-36b-v2", input: 0.55, output: 0.8, cacheRead: 0.25 },
    { match: "*solar-mini-4-5", input: 0.01, output: 0.04, cacheRead: 0.001 },
    { match: "*step-5-preview", input: 1, output: 2.7, cacheRead: 0.1 },
    { match: "*unslopnemo-12b", input: 0.4, output: 0.4 },
    { match: "*claude-opus-5", input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    { match: "*daisyrose-27b", input: 0.15, output: 1.875, cacheRead: 0.0375 },
    { match: "*deepseek-chat", input: 0.2574, output: 1.0287 },
    { match: "*devstral-2512", input: 0.4, output: 2, cacheRead: 0.04 },
    { match: "*fugu-ultra-v2", input: 5, output: 30, cacheRead: 0.5, longContext: { input: 10, output: 45, cacheRead: 1 }, longContextThreshold: 272000 },
    { match: "*gemini-4-neon", input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0.083333 },
    { match: "*gemma-3-4b-it", input: 0.04, output: 0.05, cacheRead: 0.02 },
    { match: "*gpt-6-sol-pro", input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, longContext: { input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 }, longContextThreshold: 272000 },
    { match: "*hermes-4-405b", input: 1, output: 3, cacheRead: 0.2 },
    { match: "*inkling-small", input: 0.45, output: 1.2, cacheRead: 0.1 },
    { match: "*l3-lunaris-8b", input: 0.04, output: 0.05 },
    { match: "*lfm-3-1[.-]7b", input: 0.08, output: 0.2, cacheRead: 0.02 },
    { match: "*llama-4-scout", input: 0.1, output: 0.3 },
    { match: "*magnum-v4-72b", input: 2.5, output: 5, cacheRead: 2.5 },
    { match: "*mistral-large", input: 2, output: 6, cacheRead: 0.2 },
    { match: "*morph-v3-fast", input: 0.8, output: 1.2 },
    { match: "*nova-micro-v1", input: 0.035, output: 0.14 },
    { match: "*qwen3-30b-a3b", input: 0.12, output: 0.5 },
    { match: "*qwen3[.-]5-9b", input: 0.076, output: 0.112, cacheRead: 0.069 },
    { match: "*relace-search", input: 1, output: 3 },
    { match: "*sakana-namazu", input: 0.95, output: 4, cacheRead: 0.15 },
    { match: "*glm-5v-turbo", input: 1.2, output: 4, cacheRead: 0.24 },
    { match: "*gpt-oss-120b", input: 0.05, output: 0.25, cacheRead: 0.05 },
    { match: "*grok-4[.-]20", input: 1.25, output: 2.5, cacheRead: 0.2, longContext: { input: 2.5, output: 5, cacheRead: 0.4 }, longContextThreshold: 200000 },
    { match: "*kimi-k2-0905", input: 0.6, output: 2.5 },
    { match: "*kimi-k2[.-]5", input: 0.6, output: 3 },
    { match: "*kimi-k2[.-]6", input: 0.65, output: 3.41, cacheRead: 0.15 },
    { match: "*mistral-nemo", input: 0.029, output: 0.03 },
    { match: "*mistral-saba", input: 0.2, output: 0.6, cacheRead: 0.02 },
    { match: "*nova-lite-v1", input: 0.06, output: 0.24 },
    { match: "*reka-flash-3", input: 0.1, output: 0.2 },
    { match: "*aion-2[.-]0", input: 0.8, output: 1.6, cacheRead: 0.2 },
    { match: "*aion-3[.-]0", input: 3, output: 6, cacheRead: 0.75 },
    { match: "*aion-3[.-]5", input: 3, output: 6, cacheRead: 0.75 },
    { match: "*glm-4[.-]5v", input: 0.6, output: 1.8, cacheRead: 0.11 },
    { match: "*glm-4[.-]6v", input: 0.3, output: 0.9, cacheRead: 0.05 },
    { match: "*glm-5-turbo", input: 1.2, output: 4, cacheRead: 0.24 },
    { match: "*gpt-4o-mini", input: 0.15, output: 0.6, cacheRead: 0.075 },
    { match: "*gpt-5-image", input: 10, output: 10, cacheRead: 1.25 },
    { match: "*gpt-6-astra", input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, longContext: { input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }, longContextThreshold: 272000 },
    { match: "*gpt-oss-20b", input: 0.075, output: 0.3, cacheRead: 0.0375 },
    { match: "*grok-4[.-]3", input: 1.25, output: 2.5, cacheRead: 0.2, longContext: { input: 2.5, output: 5, cacheRead: 0.4 }, longContextThreshold: 200000 },
    { match: "*grok-4[.-]5", input: 2, output: 6, cacheRead: 0.3, longContext: { input: 4, output: 12, cacheRead: 0.6 }, longContextThreshold: 200000 },
    { match: "*grok-4[.-]6", input: 2, output: 6, cacheRead: 0.5, longContext: { input: 4, output: 12, cacheRead: 1 }, longContextThreshold: 200000 },
    { match: "*grok-4[.-]7", input: 2, output: 6, cacheRead: 0.5, longContext: { input: 4, output: 12, cacheRead: 1 }, longContextThreshold: 200000 },
    { match: "*grok-latest", input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0, longContext: { input: 4, output: 12, cacheRead: 1, cacheWrite: 0 }, longContextThreshold: 200000 },
    { match: "*hy4-preview", input: 0.834, output: 2.501, cacheRead: 0.042 },
    { match: "*kimi-latest", input: 0.1453, output: 12.2894, cacheRead: 0.14 },
    { match: "*muse-wonder", input: 4, output: 20, cacheRead: 0.2 },
    { match: "*nex-n2[.-]6", input: 0.12, output: 0.4, cacheRead: 0.024 },
    { match: "*nova-pro-v1", input: 0.8, output: 3.2 },
    { match: "*qwen3-coder", input: 0.3, output: 1, cacheRead: 0.1 },
    { match: "*solar-mini4", input: 0.05, output: 0.2, cacheRead: 0.005 },
    { match: "*fugu-ultra", input: 5, output: 30, cacheRead: 0.5, longContext: { input: 10, output: 45, cacheRead: 1 }, longContextThreshold: 272000 },
    { match: "*glm-4[.-]5", input: 0.6, output: 2.2, cacheRead: 0.11 },
    { match: "*glm-4[.-]6", input: 0.5, output: 2, cacheRead: 0.1 },
    { match: "*glm-4[.-]7", input: 0.4, output: 1.75, cacheRead: 0.08 },
    { match: "*glm-5[.-]1", input: 1.4, output: 4.4, cacheRead: 0.26 },
    { match: "*glm-5[.-]2", input: 0.007, output: 6.8, cacheRead: 0.006 },
    { match: "*glm-5[.-]3", input: 0.0699, output: 1.4, cacheRead: 0.0689 },
    { match: "*glm-latest", input: 0.0698, output: 1.32, cacheRead: 0.0703 },
    { match: "*gpt-4[.-]1", input: 2, output: 8, cacheRead: 0.5 },
    { match: "*gpt-5-mini", input: 0.25, output: 2, cacheRead: 0.025 },
    { match: "*gpt-5-nano", input: 0.05, output: 0.4, cacheRead: 0.005 },
    { match: "*gpt-5[.-]1", input: 1.25, output: 10, cacheRead: 0.125 },
    { match: "*gpt-5[.-]2", input: 1.75, output: 14, cacheRead: 0.175 },
    { match: "*gpt-5[.-]4", input: 2.5, output: 15, cacheRead: 0.25, longContext: { input: 5, output: 22.5, cacheRead: 0.5 }, longContextThreshold: 272000 },
    { match: "*gpt-5[.-]5", input: 5, output: 30, cacheRead: 0.5, longContext: { input: 10, output: 45, cacheRead: 1 }, longContextThreshold: 272000 },
    { match: "*gpt-6-luna", input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, longContext: { input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }, longContextThreshold: 272000 },
    { match: "*minimax-m3", input: 0.3, output: 1.2, cacheRead: 0.06 },
    { match: "*muse-ember", input: 0.1, output: 0.5, cacheRead: 0.004, cacheWrite: 0.125 },
    { match: "*palmyra-x5", input: 0.6, output: 6 },
    { match: "*particle-1", input: 0.07, output: 0.5, cacheRead: 0.03 },
    { match: "*solar-pro4", input: 0.15, output: 0.6, cacheRead: 0.03 },
    { match: "*command-a", input: 2.5, output: 10 },
    { match: "*gpt-5-pro", input: 15, output: 120 },
    { match: "*gpt-6-sol", input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, longContext: { input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 }, longContextThreshold: 272000 },
    { match: "*gpt-audio", input: 2.5, output: 10 },
    { match: "*hy-mt2-7b", input: 0.074, output: 0.295 },
    { match: "*hy4-flash", input: 0.035, output: 0.1405, cacheRead: 0.0015 },
    { match: "*qwen-plus", input: 0.26, output: 0.78, cacheRead: 0.052, cacheWrite: 0.325, longContext: { input: 0.78, output: 2.34, cacheRead: 0.156, cacheWrite: 0.975 }, longContextThreshold: 256000 },
    { match: "*qwen3-14b", input: 0.12, output: 0.24 },
    { match: "*qwen3-32b", input: 0.08, output: 0.28 },
    { match: "*qwen4-max", input: 1.425, output: 4.275, cacheRead: 0.07125, cacheWrite: 1.78125 },
    { match: "*reka-edge", input: 0.1, output: 0.1 },
    { match: "*sonar-pro", input: 3, output: 15 },
    { match: "*summarize", input: 0.04, output: 0 },
    { match: "*fugu-max", input: 2, output: 6, cacheRead: 0.25 },
    { match: "*ember-1", input: 3, output: 15, cacheRead: 0.3 },
    { match: "*extract", input: 0.04, output: 0 },
    { match: "*glimpse", input: 0.6, output: 3, cacheRead: 0.06 },
    { match: "*inkling", input: 1, output: 4.05, cacheRead: 0.17 },
    { match: "*kimi-k3", input: 0.192, output: 16, cacheRead: 0.182 },
    { match: "*motif-3", input: 0.3, output: 1.2, cacheRead: 0.06 },
    { match: "*gpt-4o", input: 2.5, output: 10, cacheRead: 1.25 },
    { match: "*o3-pro", input: 20, output: 80 },
    { match: "*weaver", input: 0.3, output: 0.5, cacheRead: 0.3 },
    { match: "*glm-5", input: 1, output: 3.2, cacheRead: 0.2 },
    { match: "*gpt-4", input: 30, output: 60 },
    { match: "*gpt-5", input: 1.25, output: 10, cacheRead: 0.125 },
    { match: "*phi-4", input: 0.07, output: 0.14 },
    { match: "*sonar", input: 1, output: 1 },
    { match: "*hy3", input: 0.132, output: 0.528, cacheRead: 0.033 },
    { match: "*hy4", input: 0.417, output: 1.2505, cacheRead: 0.021 },
    { match: "*o3", input: 2, output: 8, cacheRead: 0.5 },
  ],
};

let active: ModelCostDoc = BUNDLED_MODEL_COSTS;

/** Replace the active catalog. Returns false (and keeps the old one) when the
 * document is malformed or has no valid rows. */
export function setModelCostCatalog(doc: unknown): boolean {
  const parsed = parseModelCostDoc(doc);
  if (!parsed) return false;
  active = parsed;
  return true;
}

function getModelCostCatalog(): ModelCostDoc {
  return active;
}

export function resetModelCostCatalogForTests(): void {
  active = BUNDLED_MODEL_COSTS;
}

/** First catalog row matching this model id. */
export function lookupModelCost(model: string): ModelCostEntry | undefined {
  const m = model.trim();
  if (!m) return undefined;
  return active.models.find((entry) => modelGlobMatch(entry.match, m));
}

function parseModelCostDoc(doc: unknown): ModelCostDoc | null {
  if (!doc || typeof doc !== "object") return null;
  const raw = doc as { models?: unknown; version?: unknown; updatedAt?: unknown };
  if (!Array.isArray(raw.models)) return null;
  const models: ModelCostEntry[] = [];
  for (const item of raw.models) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const match = typeof row.match === "string" ? row.match.trim() : "";
    const input = row.input;
    const output = row.output;
    const cacheRead = row.cacheRead;
    const cacheWrite = row.cacheWrite;
    if (!match) continue;
    if (!isPrice(input) || !isPrice(output)) continue;
    if (cacheRead !== undefined && !isPrice(cacheRead)) continue;
    if (cacheWrite !== undefined && !isPrice(cacheWrite)) continue;
    let longContext: ModelCostEntry["longContext"];
    if (row.longContext !== undefined) {
      if (!row.longContext || typeof row.longContext !== "object") continue;
      const lc = row.longContext as Record<string, unknown>;
      if (!isPrice(lc.input) || !isPrice(lc.output)) continue;
      if (lc.cacheRead !== undefined && !isPrice(lc.cacheRead)) continue;
      if (lc.cacheWrite !== undefined && !isPrice(lc.cacheWrite)) continue;
      longContext = {
        input: lc.input,
        output: lc.output,
        ...(typeof lc.cacheRead === "number" ? { cacheRead: lc.cacheRead } : {}),
        ...(typeof lc.cacheWrite === "number" ? { cacheWrite: lc.cacheWrite } : {}),
      };
    }
    const threshold = row.longContextThreshold;
    if (threshold !== undefined && !isPrice(threshold)) continue;
    models.push({
      match,
      input,
      output,
      ...(typeof cacheRead === "number" ? { cacheRead } : {}),
      ...(typeof cacheWrite === "number" ? { cacheWrite } : {}),
      ...(longContext ? { longContext } : {}),
      ...(typeof threshold === "number" ? { longContextThreshold: threshold } : {}),
    });
  }
  if (models.length === 0) return null;
  return {
    version: typeof raw.version === "number" ? raw.version : 1,
    ...(typeof raw.updatedAt === "string" ? { updatedAt: raw.updatedAt } : {}),
    models,
  };
}

function isPrice(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

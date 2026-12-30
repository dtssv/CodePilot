// One selector for the static model-family refinement. The public skeleton
// stays family-agnostic; only this module maps a model id onto a short
// delta. A resolved user template always wins over the builtin delta.

export type ModelFamily = "anthropic" | "gpt" | "kimi" | "gemini" | "generic";

const FAMILY_DELTAS: Record<Exclude<ModelFamily, "generic">, string> = {
  anthropic:
    "Issue independent tool calls together in one turn. Match the surrounding comment density; keep comments sparse outside code. " +
    "Keep the cached system prefix intact; put turn-local state only in the trailing runtime context.",
  gpt:
    "When apply_patch is advertised, send one patch for a multi-hunk edit instead of several search-replace calls. " +
    "Prefer concise, outcome-first answers and follow each tool schema exactly.",
  kimi:
    "Call tools with the declared argument object. Do not wrap tool calls in extra XML or markdown fences. " +
    "Handle brief checks yourself unless asked to use a subagent; once you start one, wait for its result instead of repeating its work.",
  gemini: "Use the advertised tool names verbatim. Do not wrap tool calls in markdown fences or invent parameters.",
};

export function detectModelFamily(model: string | undefined): ModelFamily {
  const id = (model ?? "").toLowerCase();
  if (!id) return "generic";
  if (id.includes("claude") || id.includes("anthropic")) return "anthropic";
  if (id.includes("kimi")) return "kimi";
  if (id.includes("gemini")) return "gemini";
  if (id.includes("gpt") || id.includes("codex") || /(^|[^a-z])o[1-4]([^a-z]|$)/.test(id)) {
    return "gpt";
  }
  return "generic";
}

export function builtinFamilyInstructions(model: string | undefined): string | undefined {
  const family = detectModelFamily(model);
  if (family === "generic") return undefined;
  return FAMILY_DELTAS[family];
}

/** Resolve the static model-instructions section. A catalog `instructionsRef`
 * that hits a user template replaces the builtin family delta; an unknown
 * ref falls through to the family delta rather than inventing text. */
export function resolveModelInstructions(opts: {
  model?: string | undefined;
  instructionsRef?: string | undefined;
  templates?: Record<string, string> | undefined;
}): string | undefined {
  const ref = opts.instructionsRef?.trim();
  if (ref) {
    const templated = opts.templates?.[ref]?.trim();
    if (templated) return templated;
  }
  return builtinFamilyInstructions(opts.model);
}

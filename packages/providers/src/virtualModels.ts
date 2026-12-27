// Virtual model routing: a selectable `virtual/<id>` model that dispatches
// every request to a physical model chosen by reasoning effort. Selection
// and dispatch stay separate — the session selects the virtual model, the
// wire carries the physical one, and assistant messages record what actually
// answered, so replay across routed models reads like a manual switch.
// Routing is a pure function of config: same effort always resolves to the
// same physical model, which keeps tool follow-ups and retries of a turn on
// one model without any sticky bookkeeping.

import type { ReasoningEffortChoice } from "@codepilot/contracts/reasoningEffort.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";

export const VIRTUAL_MODEL_PREFIX = "virtual/";

/** One virtual model: effort level → physical model id on the session's
 * provider. `default` covers levels without an explicit entry. */
export interface VirtualModelDef {
  name?: string | undefined;
  description?: string | undefined;
  levels: Partial<Record<ReasoningEffortChoice | "default", string>>;
}

export function isVirtualModelId(model: string | undefined): model is string {
  return typeof model === "string" && model.startsWith(VIRTUAL_MODEL_PREFIX);
}

/** Validate a definition at the session-build boundary. Returns an error
 * string, or null when usable: at least one mapping, non-empty targets, no
 * virtual-to-vertical chains, and either a `default` or full level coverage. */
export function validateVirtualModel(id: string, def: VirtualModelDef): string | null {
  const entries = Object.entries(def.levels ?? {}).filter(([, v]) => typeof v === "string");
  if (entries.length === 0) return `virtual model "${id}" maps no effort level to a model`;
  for (const [level, target] of entries) {
    if (!target.trim()) return `virtual model "${id}" level "${level}" has an empty target`;
    if (isVirtualModelId(target)) return `virtual model "${id}" level "${level}" routes to another virtual model — not supported`;
  }
  if (!def.levels.default) {
    const covered = new Set(Object.keys(def.levels));
    const missing = ["off", "minimal", "low", "medium", "high", "xhigh", "max"].filter((l) => !covered.has(l));
    if (missing.length > 0) {
      return `virtual model "${id}" has no default mapping and leaves levels unrouted: ${missing.join(", ")}`;
    }
  }
  return null;
}

/** Physical model for an effort: explicit level mapping, then `default`. */
export function resolveRoute(def: VirtualModelDef, effort: ReasoningEffortChoice | undefined): string {
  const key = effort ?? "medium";
  return def.levels[key] ?? def.levels.default ?? def.levels.medium ?? Object.values(def.levels)[0]!;
}

/**
 * The model a request must carry on the wire. Non-virtual selections pass
 * through untouched. An undefined or malformed virtual definition passes
 * through as well — validation already failed the session build loudly, so
 * this branch is unreachable in practice and must not throw mid-turn.
 */
export function resolveWireModel(config: Pick<CodepilotConfig, "model" | "virtualModels" | "reasoningEffort">, providerDefault: string): string {
  const selected = config.model ?? providerDefault;
  if (!isVirtualModelId(selected)) return selected;
  const def = config.virtualModels?.[selected.slice(VIRTUAL_MODEL_PREFIX.length)] as VirtualModelDef | undefined;
  if (!def || validateVirtualModel(selected.slice(VIRTUAL_MODEL_PREFIX.length), def) !== null) return selected;
  return resolveRoute(def, config.reasoningEffort as ReasoningEffortChoice | undefined);
}

/** Throw when the config selects a virtual model that is missing or invalid.
 * Runs at session build so a typo fails before the first turn, not as an
 * opaque provider error mid-turn. */
export function assertVirtualModelConfig(config: Pick<CodepilotConfig, "model" | "virtualModels">): void {
  if (!isVirtualModelId(config.model)) return;
  const id = config.model!.slice(VIRTUAL_MODEL_PREFIX.length);
  const def = config.virtualModels?.[id] as VirtualModelDef | undefined;
  if (!def) throw new Error(`virtual model "virtual/${id}" is not defined in config.virtualModels`);
  const invalid = validateVirtualModel(id, def);
  if (invalid) throw new Error(invalid);
}

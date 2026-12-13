/**
 * Translate a reasoning-effort level into the provider's wire shape.
 *
 * The *how* (plain effort field / thinking budget / toggle) is data from the
 * remote catalog, not a vendor switch in each adapter. Adapters pass
 * `opts.reasoningWire` (looked up from `model-reasoning.json`) and fall back to
 * their historical default when the catalog has no row for the model.
 */

import type { ReasoningWire } from "@codepilot/contracts/modelReasoning.js";
import type { ReasoningEffort } from "@codepilot/contracts/reasoningEffort.js";

/** Effort → thinking-token budget. Shared by the Anthropic and Gemini adapters;
 * values stay inside both APIs' accepted ranges (Gemini clamps further). */
export const EFFORT_BUDGET: Record<ReasoningEffort, number> = {
  minimal: 1024,
  low: 4096,
  medium: 10_000,
  high: 24_000,
  xhigh: 48_000,
  max: 64_000,
};

/** Assign `value` at a dotted path (`reasoning.effort`), creating objects. */
export function setPath(
  target: Record<string, unknown>,
  path: string,
  value: unknown,
): void {
  const parts = path.split(".").filter(Boolean);
  if (parts.length === 0) return;
  let node = target;
  for (const part of parts.slice(0, -1)) {
    const next = node[part];
    if (!next || typeof next !== "object") node[part] = {};
    node = node[part] as Record<string, unknown>;
  }
  node[parts[parts.length - 1]!] = value;
}

/**
 * Apply an effort-kind wire (`reasoning_effort`, `reasoning.effort`).
 * Returns false when the wire is not effort-shaped, so the caller can fall back
 * to its built-in field.
 */
export function applyEffortWire(
  body: Record<string, unknown>,
  wire: ReasoningWire | undefined,
  effort: ReasoningEffort,
): boolean {
  if (wire?.kind !== "effort") return false;
  if (wire.summary) {
    setPath(body, wire.field, effort);
    const parent = wire.field.split(".").slice(0, -1);
    if (parent.length > 0) setPath(body, [...parent, "summary"].join("."), wire.summary);
    return true;
  }
  setPath(body, wire.field, effort);
  return true;
}

/**
 * Apply a toggle-kind wire: the model only knows on/off, so a level collapses
 * to enabling thinking. Providers that take a boolean get `true`; object-shaped
 * toggles (`{ type: "enabled" }`) are what the OpenAI-dialect gateways accept.
 */
export function applyToggleWire(
  body: Record<string, unknown>,
  wire: ReasoningWire | undefined,
  on: boolean,
): boolean {
  if (wire?.kind !== "toggle") return false;
  setPath(body, wire.field, on ? { type: "enabled" } : { type: "disabled" });
  return true;
}

/**
 * Budget for an effort. A per-model `budgets` override (from the catalog row)
 * wins over the shared table; the wire's `min` floors the result so a model
 * never gets a budget the API would reject.
 */
export function budgetForEffort(
  effort: ReasoningEffort,
  wire: ReasoningWire | undefined,
): number {
  const override = wire?.kind === "budget" ? wire.budgets?.[effort] : undefined;
  const budget = override ?? EFFORT_BUDGET[effort];
  const min = wire?.kind === "budget" ? (wire.min ?? 0) : 0;
  return Math.max(budget, min);
}

/** Answer headroom to reserve above a thinking budget (catalog-first). */
export function headroomFor(wire: ReasoningWire | undefined, fallback: number): number {
  return wire?.kind === "budget" && typeof wire.answerHeadroom === "number"
    ? wire.answerHeadroom
    : fallback;
}

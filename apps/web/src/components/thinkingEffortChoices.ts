/**
 * Shared thinking-intensity helpers for the model chip and the intensity chip.
 *
 * The tier list comes from core (`reasoningEffortChoicesForModel`), so both
 * controls agree on what a model accepts: an explicit per-model
 * `modelCapabilities.reasoningEffortChoices` override wins, then the remote
 * catalog, then the id heuristic.
 */

import {
  reasoningEffortChoicesForModel,
  type ReasoningEffortCaps,
  type ReasoningEffortChoice,
} from "../reasoningEffort.js";
import { t } from "../i18n.js";

/** Providers whose wire dialect the heuristic keys off. */
export function providerKind(label: string, providerId: string): string | undefined {
  const s = `${label} ${providerId}`.toLowerCase();
  if (s.includes("anthropic") || s.includes("claude")) return "anthropic";
  if (s.includes("openai") || s.includes("copilot")) return "openai";
  if (s.includes("gemini") || s.includes("google")) return "gemini";
  return undefined;
}

/** `providerId::model` key used by the caps map. */
export function capsKey(providerId: string, model: string): string {
  return `${providerId}::${model}`;
}

export function capsFor(
  capsByKey: Record<string, ReasoningEffortCaps>,
  providerId: string,
  model: string,
): ReasoningEffortCaps | undefined {
  return capsByKey[capsKey(providerId, model)];
}

/** Tiers this model exposes; empty means it has no effort knob. */
export function effortChoices(
  model: string,
  providerLabel: string,
  providerId: string,
  capsByKey: Record<string, ReasoningEffortCaps>,
): ReasoningEffortChoice[] {
  return reasoningEffortChoicesForModel(
    model,
    providerKind(providerLabel, providerId),
    capsFor(capsByKey, providerId, model),
  );
}

export function effortLabel(choice: ReasoningEffortChoice): string {
  if (choice === "off") return t("Think off");
  if (choice === "minimal") return t("Think minimal");
  if (choice === "low") return t("Think low");
  if (choice === "medium") return t("Think medium");
  if (choice === "high") return t("Think high");
  if (choice === "xhigh") return t("Think xhigh");
  return t("Think max");
}

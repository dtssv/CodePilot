/**
 * Thinking-intensity plumbing shared by the TUI's `/think` command and the
 * `/model` picker: which tiers a model exposes, and how to push the choice onto
 * a local or remote session.
 *
 * The tier list comes from core (`reasoningEffortChoicesForModel`), so the TUI
 * can never drift from what the web picker offers. An explicit per-model
 * `modelCapabilities.reasoningEffortChoices` still wins over the id heuristic.
 */
import type { Session } from "@codepilot/core";
import {
  reasoningEffortChoicesForModel,
  reasoningEffortFromChoice,
  type ReasoningEffortCaps,
  type ReasoningEffortChoice,
} from "@codepilot/core";

/** Providers whose wire dialect the heuristic keys off (mirrors the web UI). */
function providerKind(session: Session, providerId: string | undefined): string | undefined {
  const cfg = session.getConfig() as {
    provider?: string;
    providers?: Record<string, { provider?: string; displayName?: string }>;
  };
  const preset = providerId ? cfg.providers?.[providerId] : undefined;
  const s = `${preset?.provider ?? ""} ${preset?.displayName ?? ""} ${
    providerId ?? cfg.provider ?? ""
  }`.toLowerCase();
  if (s.includes("anthropic") || s.includes("claude")) return "anthropic";
  if (s.includes("openai") || s.includes("copilot")) return "openai";
  if (s.includes("gemini") || s.includes("google")) return "gemini";
  return undefined;
}

/** Per-model override from the provider preset, when the user set one. */
function capsFor(
  session: Session,
  providerId: string | undefined,
  model: string,
): ReasoningEffortCaps | undefined {
  if (!providerId) return undefined;
  const cfg = session.getConfig() as {
    providers?: Record<string, { modelCapabilities?: Record<string, ReasoningEffortCaps> }>;
  };
  const caps = cfg.providers?.[providerId]?.modelCapabilities?.[model];
  return caps?.reasoningEffortChoices ? { reasoningEffortChoices: caps.reasoningEffortChoices } : undefined;
}

/** Tiers this model exposes; empty means the model has no effort knob. */
export function effortChoicesForModel(
  session: Session,
  providerId: string | undefined,
  model: string,
): ReasoningEffortChoice[] {
  return reasoningEffortChoicesForModel(model, providerKind(session, providerId), capsFor(session, providerId, model));
}

/**
 * Push an intensity onto the session. `off` clears it so the provider applies
 * its own default rather than an explicit low tier.
 */
export async function applyReasoningEffort(
  session: Session,
  choice: ReasoningEffortChoice,
): Promise<void> {
  const effort = reasoningEffortFromChoice(choice);
  const target = session as unknown as {
    setReasoningEffort?: (e: typeof effort) => Promise<void> | void;
  };
  if (typeof target.setReasoningEffort !== "function") return;
  await target.setReasoningEffort(effort);
}

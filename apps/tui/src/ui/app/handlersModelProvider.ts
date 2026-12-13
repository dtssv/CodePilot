/**
 * Model, provider, and reasoning-effort commands. Split from commandHandlers.ts.
 */

import type { CommandResult } from "../commands.js";
import type { SlashCommandHost, SlashCommandOutcome } from "./slashTypes.js";
import { loadDefaultReasoningPref, loadReasoningPrefChoice, reasoningChoiceLabel, saveReasoningPref } from "../reasoningPref.js";
import { applyThink, applyThinkDefault } from "./handlersShared.js";
import type { SelectOption } from "../SelectMenu.js";
import { effortChoicesForModel } from "../modelEffort.js";
import { loadRecentModels } from "../modelRecents.js";
import { reasoningEffortToChoice } from "@codepilot/core";
import type { ReasoningEffortChoice } from "@codepilot/core";

export async function handleListModels(
  result: Extract<CommandResult, { kind: "list-models" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const { listSelectableModels } = await import("@codepilot/core");
    const models = listSelectableModels(host.session.meta.getConfig()).filter(
      (m) => m.kind === "chat",
    );
    if (models.length === 0) {
      host.dispatch({
        type: "set-notice",
        text: "No selectable models — run /connect to add a provider",
      });
    } else {
      // Recent picks first as their own group — the provider groups
      // stay intact below, so nothing leaves its original section.
      const recents = loadRecentModels();
      const recentRows: typeof models = [];
      for (const r of recents) {
        const hit = models.find((m) => m.model === r.model && (r.providerId === undefined || m.providerId === r.providerId));
        if (hit) recentRows.push({ ...hit, id: `recent::${hit.id}`, providerLabel: "Recently used" });
      }
      host.setModelPickerRows([...recentRows, ...models]);
      host.setShowModelPicker(true);
    }
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to list models: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleSetModel(
  result: Extract<CommandResult, { kind: "set-model" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  try {
    const { resolveModelTarget } = await import("@codepilot/core");
    const resolved = resolveModelTarget(host.session.meta.getConfig(), result.model);
    await host.session.models.setModel(resolved.model, resolved.providerId);
    const pid = host.session.models.getProviderId();
    const label = pid ? `${pid}/${host.session.models.getModel()}` : host.session.models.getModel();
    host.dispatch({ type: "set-model", model: host.session.models.getModel(), providerId: pid });
    host.dispatch({ type: "set-notice", text: `Model set to ${label}` });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to set model: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handlePickThink(
  result: Extract<CommandResult, { kind: "pick-think" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  const model = host.state.model;
  const choices = model
    ? effortChoicesForModel(host.session, host.state.providerId, model)
    : [];
  if (choices.length === 0) {
    host.dispatch({
      type: "set-notice",
      text: model
        ? `No thinking intensity for ${model}`
        : "No model selected — run /model first",
    });
    return { kind: "done" };
  }
  // `follow` drops this model's entry so the default takes over; the
  // tiers after it are the model's own.
  const hasOverride =
    loadReasoningPrefChoice(model ?? "", host.state.providerId) !== undefined;
  host.setSelectOverlay({
    title: "/think  (thinking intensity)",
    current: hasOverride
      ? reasoningEffortToChoice(host.state.reasoningEffort)
      : "follow",
    options: [
      {
        value: "follow",
        label: "follow default",
        description: `${reasoningChoiceLabel(
          loadDefaultReasoningPref() ?? "off",
        )} unless this model is overridden`,
      },
      ...choices.map((c) => ({
        value: c,
        label: reasoningChoiceLabel(c),
        description: c === "off" ? "provider default" : undefined,
      })),
    ],
    onPick: (choice) => {
      host.setSelectOverlay(null);
      void applyThink(
        host,
        choice === "follow" ? undefined : (choice as ReasoningEffortChoice),
      );
    },
  });
  return { kind: "done" };
}

export async function handleSetThink(
  result: Extract<CommandResult, { kind: "set-think" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  await applyThink(host, result.choice);
  return { kind: "done" };
}

export async function handleSetThinkDefault(
  result: Extract<CommandResult, { kind: "set-think-default" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  await applyThinkDefault(host, result.effort);
  return { kind: "done" };
}

export async function handlePickProvider(
  result: Extract<CommandResult, { kind: "pick-provider" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  const providers =
    (host.session.meta.getConfig() as { providers?: Record<string, { displayName?: string; model?: string }> })
      .providers ?? {};
  const options: SelectOption[] = Object.entries(providers).map(([id, p]) => ({
    value: id,
    label: p.displayName ?? id,
    description: p.model ?? id,
  }));
  if (options.length === 0) {
    host.dispatch({
      type: "set-notice",
      text: "No providers configured — run /connect first",
    });
    return { kind: "done" };
  }
  host.setSelectOverlay({
    title: "/provider",
    options,
    current: host.session.models.getProviderId(),
    onPick: (id) => {
      host.setSelectOverlay(null);
      void host.applyProvider(id);
    },
  });
  return { kind: "done" };
}

export async function handleSetProvider(
  result: Extract<CommandResult, { kind: "set-provider" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  await host.applyProvider(result.providerId);
  return { kind: "done" };
}

/**
 * Shared helpers for slash-command handlers. Split from commandHandlers.ts.
 */

import { reasoningEffortFromChoice } from "@codepilot/config/reasoningEffort.js";
import type { ReasoningEffort, ReasoningEffortChoice } from "@codepilot/core";
import { t } from "../../i18n.js";
import { applyReasoningEffort } from "../modelEffort.js";
import { loadDefaultReasoningPref, loadReasoningPrefChoice, reasoningChoiceLabel, saveDefaultReasoningPref, saveReasoningPref } from "../reasoningPref.js";
import type { TuiState } from "../state.js";
import { toolFilePaths } from "../theme.js";
import type { SlashCommandHost } from "./slashTypes.js";

export function turnTouchedPaths(rows: TuiState["rows"]): string[] {
  let lastUser = -1;
  rows.forEach((row, i) => {
    if (row.kind === "user") lastUser = i;
  });
  const out = new Set<string>();
  for (const row of rows.slice(lastUser + 1)) {
    if (row.kind !== "tool") continue;
    if (row.tool.category !== "edit" && row.tool.category !== "write") continue;
    for (const p of toolFilePaths(row.tool.input)) out.add(p);
  }
  return [...out];
}

export function pathsMatch(toolPath: string, diffPath: string): boolean {
  if (toolPath === diffPath) return true;
  const norm = (p: string): string => p.replace(/^\.\//, "").replace(/^\/+/, "");
  const a = norm(toolPath);
  const b = norm(diffPath);
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

export async function applyThink(host: SlashCommandHost, choice: ReasoningEffortChoice | undefined): Promise<void> {
  const model = host.state.model;
  if (!model) {
    host.dispatch({
      type: "set-notice",
      text: t("No model selected — run /model first"),
    });
    return;
  }
  const effort = choice === undefined ? loadDefaultReasoningPref() : reasoningEffortFromChoice(choice);
  try {
    saveReasoningPref(model, host.state.providerId, choice);
    await applyReasoningEffort(host.session, effort ?? "off");
    host.dispatch({
      type: "set-model",
      model,
      providerId: host.state.providerId,
      reasoningEffort: effort,
    });
    host.dispatch({
      type: "set-notice",
      text: choice === undefined ? `follow default (${reasoningChoiceLabel(effort ?? "off")}) · ${model}` : `${reasoningChoiceLabel(choice)} · ${model}`,
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to set thinking intensity: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

export async function applyThinkDefault(host: SlashCommandHost, effort: ReasoningEffort | undefined): Promise<void> {
  try {
    saveDefaultReasoningPref(effort);
    const model = host.state.model;
    // A model with its own entry keeps it; only the inheriting ones move.
    const override = model ? loadReasoningPrefChoice(model, host.state.providerId) : undefined;
    if (model && override === undefined) {
      await applyReasoningEffort(host.session, effort ?? "off");
      host.dispatch({
        type: "set-model",
        model,
        providerId: host.state.providerId,
        reasoningEffort: effort,
      });
    }
    host.dispatch({
      type: "set-notice",
      text: `default thinking intensity: ${effort ?? "provider default"}`,
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to set default intensity: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

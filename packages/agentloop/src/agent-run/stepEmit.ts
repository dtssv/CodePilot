// Step-scoped emission helpers: the per-turn budget snapshot for client
// status lines and the tool-surface drift publication.

import type { Event } from "@codepilot/contracts/events.js";
import type { PolicyContext } from "../stepPolicy.js";
import type { StepContext } from "./stepRunner.js";

/** Per-turn budget snapshot for the client status line (non-persisted). A
 * UI can show turn/ceiling and the stall streak; `warning` is set on the
 * turns at/after the "turns left" threshold so a status line can highlight
 * an imminent wind-down. */
export async function emitTurnBudget(
  emitAux: (e: Event) => Promise<void>,
  turn: number,
  cfg: StepContext["config"],
  progress: PolicyContext["progress"],
  budgetWarning: boolean,
): Promise<void> {
  await emitAux({
    type: "turn_budget",
    turn,
    windDownAt: Number.isFinite(cfg.windDownAt) ? cfg.windDownAt : null,
    maxTurns: Number.isFinite(cfg.maxTurns) ? cfg.maxTurns : null,
    stalledTurns: progress.turnsSinceNoProgress,
    ...(budgetWarning ? { warning: true } : {}),
  });
}

/** Publish the current tool surface when the advertised set drifted from
 * the persisted one; the persisted snapshot is updated in place. */
export async function emitToolSurfaceIfDrifted(
  advertisedToolNames: ReadonlySet<string> | undefined,
  persistedToolSurface: ReadonlySet<string> | undefined,
  replacePersistedToolSurface: ((names: readonly string[]) => void) | undefined,
  emit: (e: Event) => Promise<void>,
): Promise<void> {
  if (!advertisedToolNames || !persistedToolSurface) return;
  // Preserve advertisement order so reload reseeds the same wire tools prefix.
  const union = [...advertisedToolNames];
  const drifted = union.length !== persistedToolSurface.size || union.some((n) => !persistedToolSurface.has(n));
  if (!drifted) return;
  await emit({ type: "tool_surface", names: union });
  if (replacePersistedToolSurface) replacePersistedToolSurface(union);
  if (persistedToolSurface instanceof Set) {
    persistedToolSurface.clear();
    for (const n of union) persistedToolSurface.add(n);
  }
}

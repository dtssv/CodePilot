/**
 * Recently picked models for the `/model` picker. Stored in a small JSON file
 * next to the rest of the user-level state — independent of the core session
 * stickiness (which is model-name-only and provider-blind).
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface RecentModel {
  model: string;
  providerId?: string;
  at: number;
}

const CAP = 8;

function recentsPath(): string {
  return join(homedir(), ".codepilot", "tui-recent-models.json");
}

export function loadRecentModels(): RecentModel[] {
  try {
    const raw = JSON.parse(readFileSync(recentsPath(), "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((r): r is RecentModel => !!r && typeof (r as RecentModel).model === "string")
      .slice(0, CAP);
  } catch {
    return [];
  }
}

/** Record a pick, most-recent-first, deduped by provider+model. Best-effort. */
export function recordRecentModel(model: string, providerId?: string): void {
  try {
    const rest = loadRecentModels().filter((r) => !(r.model === model && r.providerId === providerId));
    const next = [{ model, providerId, at: Date.now() }, ...rest].slice(0, CAP);
    mkdirSync(join(homedir(), ".codepilot"), { recursive: true });
    writeFileSync(recentsPath(), JSON.stringify(next, null, 2));
  } catch {
    /* recency is a convenience — never block a model switch on it */
  }
}

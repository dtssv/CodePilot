// Persistent prompt history for the web composer, newest-first in
// localStorage. Mirrors the TUI's append-only JSONL history within browser
// constraints: dedupe consecutive repeats, cap the retained set, never let
// storage failures break the composer.

const KEY = "codepilot.promptHistory";
const MAX_ENTRIES = 200;

export interface HistoryStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function backing(store?: HistoryStore): HistoryStore | undefined {
  if (store) return store;
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

/** Load newest-first. Corrupt payloads degrade to empty — history is a
 * convenience, never a startup dependency. */
export function loadPromptHistory(store?: HistoryStore): string[] {
  const b = backing(store);
  if (!b) return [];
  try {
    const raw = b.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string" && x.trim() !== "");
  } catch {
    return [];
  }
}

/** Record a submitted prompt as the newest entry. Exact repeats of the latest
 * entry collapse; older duplicates move to the front rather than piling up. */
export function rememberPrompt(text: string, store?: HistoryStore): void {
  const b = backing(store);
  const trimmed = text.trim();
  if (!b || trimmed === "") return;
  try {
    const rest = loadPromptHistory(b).filter((x) => x !== text);
    b.setItem(KEY, JSON.stringify([text, ...rest].slice(0, MAX_ENTRIES)));
  } catch {
    /* best-effort: losing history must never break sending */
  }
}

/** Pure browse-step over a newest-first list — extracted for the composer's
 * arrow-key handler. `index` is the current position (-1 = not browsing);
 * dir -1 steps older, +1 steps newer. Returns the next index, clamped, or
 * -1 when stepping newer past the newest entry (the draft resumes). */
export function browseStep(entries: readonly string[], index: number, dir: -1 | 1): number {
  if (entries.length === 0) return -1;
  if (dir === -1) return Math.min(entries.length - 1, index + 1);
  return index - 1;
}

/**
 * Per-model thinking intensity, persisted as one small JSON file so a terminal
 * restart keeps the choice. Mirrors `apps/web/src/prefs.ts` (localStorage
 * there) and the same `provider::model` key shape.
 *
 * Two independent layers, matching the web chip:
 *
 * - a **default** every model follows unless it has its own entry;
 * - a per-model **override**, where `undefined` means "follow the default" and
 *   `"off"` pins the model off without touching anything else.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  REASONING_EFFORTS,
  type ReasoningEffort,
  type ReasoningEffortChoice,
} from "@codepilot/core";

/** Reserved slot for the global default: per-model keys always contain `::`. */
const DEFAULT_KEY = "#default";

const EFFORT_SET: ReadonlySet<string> = new Set(REASONING_EFFORTS);

export function defaultReasoningPrefPath(home: string = homedir()): string {
  return join(home, ".codepilot", "tui-reasoning.json");
}

function mapKey(model: string, providerId?: string): string {
  return `${providerId?.trim() || "_"}::${model.trim()}`;
}

/** `off` pins a model off; tiers are the levels core knows. */
function isChoice(v: unknown): v is ReasoningEffortChoice {
  return v === "off" || (typeof v === "string" && EFFORT_SET.has(v));
}

/** Whole file as stored — unknown values and the default slot included. */
function readRaw(path: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return { ...(parsed as Record<string, unknown>) };
  } catch {
    return {};
  }
}

function writeRaw(path: string, map: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(map), "utf-8");
  } catch {
    /* a read-only home must not break the picker */
  }
}

/** Per-model map, fail-soft (a corrupt or unreadable file reads as empty). */
export function loadReasoningPrefs(
  path: string = defaultReasoningPrefPath(),
): Record<string, ReasoningEffortChoice> {
  const out: Record<string, ReasoningEffortChoice> = {};
  for (const [k, v] of Object.entries(readRaw(path))) {
    if (k !== DEFAULT_KEY && isChoice(v)) out[k] = v;
  }
  return out;
}

/** Intensity every model without its own entry follows. */
export function loadDefaultReasoningPref(
  path: string = defaultReasoningPrefPath(),
): ReasoningEffort | undefined {
  const v = readRaw(path)[DEFAULT_KEY];
  return typeof v === "string" && EFFORT_SET.has(v) ? (v as ReasoningEffort) : undefined;
}

export function saveDefaultReasoningPref(
  effort: ReasoningEffort | undefined,
  path: string = defaultReasoningPrefPath(),
): void {
  const map = readRaw(path);
  if (effort) map[DEFAULT_KEY] = effort;
  else delete map[DEFAULT_KEY];
  writeRaw(path, map);
}

/**
 * A model's own entry: `"off"`, an explicit tier, or `undefined` when it has no
 * opinion and should follow the default.
 */
export function loadReasoningPrefChoice(
  model: string,
  providerId?: string,
  path: string = defaultReasoningPrefPath(),
): ReasoningEffortChoice | undefined {
  if (!model.trim()) return undefined;
  return loadReasoningPrefs(path)[mapKey(model, providerId)];
}

/** Intensity in force: the model's own entry, else the default, else `off`. */
export function loadReasoningPref(
  model: string,
  providerId?: string,
  path: string = defaultReasoningPrefPath(),
): ReasoningEffortChoice {
  if (!model.trim()) return "off";
  return (
    loadReasoningPrefChoice(model, providerId, path) ??
    loadDefaultReasoningPref(path) ??
    "off"
  );
}

/**
 * Persist one model's entry. `undefined` drops it so the model tracks the
 * default again; `"off"` pins it off without touching other models.
 */
export function saveReasoningPref(
  model: string,
  providerId: string | undefined,
  choice: ReasoningEffortChoice | undefined,
  path: string = defaultReasoningPrefPath(),
): void {
  if (!model.trim()) return;
  const map = readRaw(path);
  const key = mapKey(model, providerId);
  if (choice === undefined) delete map[key];
  else map[key] = choice;
  writeRaw(path, map);
}

/** Label shown next to a model in the picker / status bar. */
export function reasoningChoiceLabel(choice: ReasoningEffortChoice): string {
  return choice === "off" ? "think off" : `think ${choice}`;
}

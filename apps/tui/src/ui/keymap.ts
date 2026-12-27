/**
 * Declarative key map + configurable keybinding resolution. KEYMAP entries
 * carry machine-readable chords in the modifier grammar
 * ("ctrl+c", "shift+enter", "esc", "up"); users remap or unbind them in
 * `~/.codepilot/keybindings.json`:
 *
 *   { "session.interrupt": "ctrl+x", "prompt.externalEditor": [] }
 *
 * An empty array unbinds the action. Unknown ids and malformed chords are
 * collected as warnings and skipped — a bad config never breaks startup.
 * The help panel renders the RESOLVED chords, so overrides are visible in-app.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface KeyBinding {
  /** Stable identifier, e.g. "prompt.send" — the unit users remap by. */
  id: string;
  /** Modifier-grammar chords, e.g. ["ctrl+r"] or ["shift+enter", "ctrl+j"]. */
  chords: readonly string[];
  /** What it does, phrased for the help panel. */
  what: string;
}

export interface KeyGroup {
  title: string;
  items: readonly KeyBinding[];
}

export const KEYMAP: readonly KeyGroup[] = [
  {
    title: "Prompt",
    items: [
      { id: "prompt.palette", chords: ["/"], what: "command palette" },
      {
        id: "prompt.fileComplete",
        chords: ["@"],
        what: "add files to the prompt",
      },
      { id: "prompt.send", chords: ["enter"], what: "send · open a card" },
      // shift+enter needs modifyOtherKeys/kitty-aware terminals; ctrl+j is the
      // legacy-reachable fallback (LF byte, distinct from enter's CR).
      {
        id: "prompt.newline",
        chords: ["shift+enter", "ctrl+j"],
        what: "newline",
      },
      {
        id: "prompt.pasteImage",
        chords: ["ctrl+v", "alt+v"],
        what: "paste image from clipboard",
      },
      // ctrl+- reaches legacy terminals as the bare 0x1f byte.
      { id: "input.undo", chords: ["ctrl+-"], what: "undo" },
      {
        id: "prompt.history",
        chords: ["ctrl+r"],
        what: "search prompt history",
      },
      {
        id: "prompt.externalEditor",
        chords: ["ctrl+g"],
        what: "edit the prompt in $EDITOR",
      },
    ],
  },
  {
    title: "Queue (while busy)",
    items: [
      { id: "queue.steer", chords: ["enter"], what: "steer the running turn" },
      {
        id: "queue.enqueue",
        chords: ["ctrl+q"],
        what: "queue the prompt for after this turn",
      },
      {
        id: "queue.takeBack",
        chords: ["up"],
        what: "pull the last queued prompt back into the editor",
      },
    ],
  },
  {
    title: "Transcript",
    items: [
      { id: "transcript.focus", chords: ["tab"], what: "focus the transcript" },
      {
        id: "transcript.move",
        chords: ["up", "down"],
        what: "move focus · scroll",
      },
      {
        id: "transcript.page",
        chords: ["pgup", "pgdn"],
        what: "page the transcript",
      },
      {
        id: "transcript.toolDetails",
        chords: ["ctrl+o"],
        what: "tool call details",
      },
    ],
  },
  {
    title: "Session",
    items: [
      {
        id: "session.cycleMode",
        chords: ["shift+tab"],
        what: "cycle collaboration mode",
      },
      { id: "session.palette", chords: ["ctrl+k"], what: "command palette" },
      {
        id: "session.interrupt",
        chords: ["ctrl+c"],
        what: "cancel the running turn",
      },
      { id: "overlay.close", chords: ["esc"], what: "close an overlay" },
    ],
  },
];

// ---------------------------------------------------------------------------
// Chord grammar + matching
// ---------------------------------------------------------------------------

/** ink's key object shape (subset the matcher consults). */
export interface InkKey {
  ctrl?: boolean;
  shift?: boolean;
  meta?: boolean;
  return?: boolean;
  tab?: boolean;
  escape?: boolean;
  upArrow?: boolean;
  downArrow?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  pageUp?: boolean;
  pageDown?: boolean;
}

interface ParsedChord {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  key: string;
}

const NAMED_KEYS = new Set(["enter", "esc", "escape", "tab", "up", "down", "left", "right", "pgup", "pgdn", "space", "backspace", "delete"]);

/** Parse a modifier-grammar chord ("ctrl+shift+x", "enter") into its parts.
 * Returns null for malformed chords (empty, unknown named key, multi-char
 * non-named key) — callers skip-and-warn rather than fail. */
export function parseChord(chord: string): ParsedChord | null {
  const parts = chord
    .toLowerCase()
    .split("+")
    .filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  const key = parts[parts.length - 1]!;
  const mods = new Set(parts.slice(0, -1));
  for (const m of mods) {
    if (m !== "ctrl" && m !== "shift" && m !== "alt" && m !== "meta") return null;
  }
  if (key.length !== 1 && !NAMED_KEYS.has(key)) return null;
  return {
    ctrl: mods.has("ctrl"),
    shift: mods.has("shift"),
    alt: mods.has("alt") || mods.has("meta"),
    key,
  };
}

/** Match an ink (input, key) pair against a chord. Ctrl/alt must match
 * exactly; shift is exact for named keys but ignored for printable letters,
 * where terminals report the shifted character itself (shift+a → "A"). */
export function matchesChord(input: string, key: InkKey, chord: string): boolean {
  const parsed = parseChord(chord);
  if (!parsed) return false;
  // ctrl+j is special in legacy terminal encoding: it arrives as the bare LF
  // byte (0x0a) with no ctrl flag — but LF is exactly what distinguishes it
  // from enter (CR, 0x0d). Match the byte; this is the only chord where the
  // modifier is implicit in the encoding itself.
  if (parsed.ctrl && !parsed.alt && !parsed.shift && parsed.key === "j") {
    return input === "\n";
  }
  // ctrl+- (and ctrl+/ctrl+_) arrive as the bare 0x1f byte with no ctrl flag
  // and an empty key name — the same implicit-modifier encoding family.
  if (parsed.ctrl && !parsed.alt && !parsed.shift && parsed.key === "-") {
    return input === "\x1f";
  }
  if (!!key.ctrl !== parsed.ctrl) return false;
  if (!!key.meta !== parsed.alt) return false;
  const k = parsed.key;
  switch (k) {
    case "enter":
      return !!key.return && !!key.shift === parsed.shift;
    case "esc":
    case "escape":
      return !!key.escape;
    case "tab":
      return !!key.tab && !!key.shift === parsed.shift;
    case "up":
      return !!key.upArrow;
    case "down":
      return !!key.downArrow;
    case "left":
      return !!key.leftArrow;
    case "right":
      return !!key.rightArrow;
    case "pgup":
      return !!key.pageUp;
    case "pgdn":
      return !!key.pageDown;
    case "space":
      return input === " ";
    case "backspace":
      return input === "\x7f" || input === "\b";
    case "delete":
      return input === "\x1b[3~";
    default:
      // shift+letter arrives as the capitalised character itself in most
      // terminals (the shift flag is unreliable for printable keys).
      if (parsed.shift) return input === k.toUpperCase();
      return !key.shift && input === k;
  }
}

/** True when the pair matches ANY chord of the resolved binding for `id`. */
export function matchesBinding(id: string, input: string, key: InkKey): boolean {
  const chords = getKeybindings().get(id) ?? [];
  return chords.some((c) => matchesChord(input, key, c));
}

// ---------------------------------------------------------------------------
// Resolution: defaults + user overrides
// ---------------------------------------------------------------------------

export interface KeybindingLoadResult {
  bindings: Map<string, readonly string[]>;
  warnings: string[];
}

/** Merge user overrides over the KEYMAP defaults. `[]` unbinds; unknown ids
 * and malformed chords warn and are skipped (fail-soft). */
export function resolveKeybindings(overrides: Record<string, string | string[]>): KeybindingLoadResult {
  const bindings = new Map<string, readonly string[]>();
  const warnings: string[] = [];
  const known = new Set<string>();
  for (const group of KEYMAP) {
    for (const item of group.items) {
      known.add(item.id);
      bindings.set(item.id, item.chords);
    }
  }
  for (const [id, value] of Object.entries(overrides)) {
    if (!known.has(id)) {
      warnings.push(`unknown keybinding id "${id}" (ignored)`);
      continue;
    }
    const list = (Array.isArray(value) ? value : [value]).filter((c): c is string => typeof c === "string");
    const valid = list.filter((c) => {
      if (!parseChord(c)) {
        warnings.push(`malformed chord "${c}" for ${id} (ignored)`);
        return false;
      }
      return true;
    });
    // Explicit [] is an unbind; but an override whose chords ALL failed
    // validation is a config error, not intent — keep the default rather than
    // silently disabling the action.
    if (valid.length > 0 || list.length === 0) bindings.set(id, valid);
  }
  return { bindings, warnings };
}

/** Load `~/.codepilot/keybindings.json` fail-soft: missing file means no
 * overrides; bad JSON or a non-object warns and is ignored entirely. */
export function loadKeybindingOverrides(path = join(homedir(), ".codepilot", "keybindings.json")): {
  overrides: Record<string, string | string[]>;
  warnings: string[];
} {
  if (!existsSync(path)) return { overrides: {}, warnings: [] };
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        overrides: {},
        warnings: ["keybindings.json must be an object (ignored)"],
      };
    }
    return {
      overrides: parsed as Record<string, string | string[]>,
      warnings: [],
    };
  } catch (err) {
    return {
      overrides: {},
      warnings: [`keybindings.json unreadable: ${(err as Error).message}`],
    };
  }
}

// ---------------------------------------------------------------------------
// Process-wide resolved bindings (config is static for the session, like themes)
// ---------------------------------------------------------------------------

let cached: {
  bindings: Map<string, readonly string[]>;
  warnings: string[];
} | null = null;

/** Resolved bindings for the session: KEYMAP defaults merged with the user's
 * keybindings.json, loaded once (the lookup path is synchronous and hot). */
export function getKeybindings(): Map<string, readonly string[]> {
  if (!cached) {
    const { overrides, warnings: loadWarnings } = loadKeybindingOverrides();
    const resolved = resolveKeybindings(overrides);
    cached = {
      bindings: resolved.bindings,
      warnings: [...loadWarnings, ...resolved.warnings],
    };
  }
  return cached.bindings;
}

/** Warnings from the initial load, for surfacing in the help panel / notices. */
export function keybindingWarnings(): string[] {
  getKeybindings();
  return cached?.warnings ?? [];
}

/** Human-readable chord list for the help panel, resolved (overrides applied).
 * Unbound actions display as "—". */
export function displayKeys(id: string): string {
  const chords = getKeybindings().get(id) ?? [];
  if (chords.length === 0) return "—";
  return chords
    .map((c) =>
      c.length === 1
        ? c
        : c
            .split("+")
            .map((p) => p[0]!.toUpperCase() + p.slice(1))
            .join("+"),
    )
    .join(" ");
}

/** Test hook: reset the cached resolution (each test re-reads config). */
/** Drop the cached resolution so the next lookup re-reads keybindings.json —
 * used by /reload after the file may have been edited externally. */
export function invalidateKeybindings(): void {
  cached = null;
}

export function resetKeybindingsForTests(): void {
  invalidateKeybindings();
}

/**
 * Named TUI palettes — whole-theme token swap mirroring the web's named
 * palettes. Each is one eight-colour `TuiPalette` set (the TUI runs on a single
 * terminal, no light/dark pair). Sync with THEME_NAMES in apps/web/src/surface.ts.
 */

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

/**
 * Semantic tokens. The first eight are the base palette every theme defines;
 * the rest are semantic roles components should read instead of repurposing
 * the nearest-looking base colour. `defineTheme` derives sane defaults for the
 * semantic roles from the base set, so a theme only overrides them when the
 * derivation looks wrong.
 */
export interface TuiPalette {
  accent: string;
  accentStrong: string;
  info: string;
  add: string;
  remove: string;
  warn: string;
  faint: string;
  edge: string;
  /** Secondary text (dimmer than body, louder than faint chrome). */
  textMuted: string;
  /** Raised surface background (panels, docks). */
  surface: string;
  /** Selected-row background in menus/lists. */
  selection: string;
  /** Focused border. */
  borderFocus: string;
  /** Outcome feedback. */
  success: string;
  error: string;
  /** Diff line backgrounds + hunk-header foreground. */
  diffAddedBg: string;
  diffRemovedBg: string;
  diffHunk: string;
  /** "Your move" signal — approvals, questions, anything waiting on the user.
   * Derived from `warn` when a theme does not define it; the two-signal
   * discipline means this hue appears ONLY where the session is blocked on
   * a human decision. */
  signal: string;
  /** The track line running down the transcript's left edge. Derived from
   * `edge` when undefined; should sit visibly above the background (~3:1)
   * without competing with text. */
  track: string;
}

/** Base colours a theme must specify; semantic roles are optional overrides. */
export type ThemeDefinition = Pick<
  TuiPalette,
  "accent" | "accentStrong" | "info" | "add" | "remove" | "warn" | "faint" | "edge"
> &
  Partial<
    Pick<
      TuiPalette,
      | "textMuted"
      | "surface"
      | "selection"
      | "borderFocus"
      | "success"
      | "error"
      | "diffAddedBg"
      | "diffRemovedBg"
      | "diffHunk"
      | "signal"
      | "track"
    >
  >;

/** Mix two hex colours, t = weight of `b` in [0,1]. */
export function blendHex(a: string, b: string, t: number): string {
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  const mix = (sa: number, sb: number): number =>
    Math.round(((pa >> sa) & 0xff) * (1 - t) + ((pb >> sb) & 0xff) * t);
  const r = mix(16, 16);
  const g = mix(8, 8);
  const bl = mix(0, 0);
  return `#${((r << 16) | (g << 8) | bl).toString(16).padStart(6, "0")}`;
}

/**
 * Fill in the semantic roles for a theme definition. Defaults assume a dark
 * terminal background (all bundled themes are dark); themes targeting light
 * terminals must override the surface/selection/diff roles explicitly.
 */
export function defineTheme(def: ThemeDefinition): TuiPalette {
  return {
    ...def,
    // A true mid-tone between faint chrome text and full-bright output: bright
    // enough to read as content, dim enough to recede behind user/assistant text.
    textMuted: def.textMuted ?? blendHex(def.faint, "#ffffff", 0.4),
    surface: def.surface ?? blendHex(def.edge, "#000000", 0.15),
    selection: def.selection ?? blendHex(def.edge, def.accent, 0.45),
    borderFocus: def.borderFocus ?? def.accent,
    success: def.success ?? def.add,
    error: def.error ?? def.remove,
    diffAddedBg: def.diffAddedBg ?? blendHex(def.edge, def.add, 0.28),
    diffRemovedBg: def.diffRemovedBg ?? blendHex(def.edge, def.remove, 0.28),
    diffHunk: def.diffHunk ?? def.info,
    signal: def.signal ?? def.warn,
    track: def.track ?? def.edge,
  };
}

export type ThemeName =
  | "default"
  | "nord"
  | "solarized"
  | "high-contrast"
  | "tokyonight"
  | "catppuccin"
  | "dracula"
  | "gruvbox";

/** All selectable palettes, in display order. */
export const THEME_NAMES: readonly ThemeName[] = [
  "default",
  "nord",
  "solarized",
  "high-contrast",
  "tokyonight",
  "catppuccin",
  "dracula",
  "gruvbox",
] as const;

export const THEMES: Record<ThemeName, TuiPalette> = {
  default: defineTheme({
    accent: "#4cc9e8",
    accentStrong: "#2fb3d9",
    info: "#93b7db",
    add: "#6bcb9b",
    remove: "#f47c74",
    warn: "#e8b04a",
    faint: "#8d929c",
    edge: "#32363d",
    // Explicit: the derivation lands too close to common dark terminal
    // backgrounds for the panel bands to read. Values mirror the web's
    // near-black default tokens.
    surface: "#1a1c20",
    selection: "#2a2e34",
    signal: "#ffb224",
    track: "#6e7480",
  }),
  nord: defineTheme({
    accent: "#88c0d0",
    accentStrong: "#8fbcbb",
    info: "#81a1c1",
    add: "#a3be8c",
    remove: "#bf616a",
    warn: "#ebcb8b",
    faint: "#7b88a1",
    edge: "#434c5e",
  }),
  solarized: defineTheme({
    accent: "#268bd2",
    accentStrong: "#2aa198",
    info: "#268bd2",
    add: "#859900",
    remove: "#dc322f",
    warn: "#b58900",
    faint: "#657b83",
    edge: "#0a4653",
    // Solarized dark base01/base02 surfaces; explicit since edge is teal-heavy.
    surface: "#073642",
    selection: "#0a4d5e",
  }),
  "high-contrast": defineTheme({
    accent: "#7cc7ff",
    accentStrong: "#a9d9ff",
    info: "#7cc7ff",
    add: "#5fe08a",
    remove: "#ff8089",
    warn: "#ffd45e",
    faint: "#b0b0b0",
    edge: "#6b6b6b",
  }),
  tokyonight: defineTheme({
    accent: "#7aa2f7",
    accentStrong: "#bb9af7",
    info: "#7dcfff",
    add: "#9ece6a",
    remove: "#f7768e",
    warn: "#e0af68",
    faint: "#565f89",
    edge: "#292e42",
    surface: "#1f2335",
    selection: "#2d3a5e",
  }),
  catppuccin: defineTheme({
    accent: "#cba6f7",
    accentStrong: "#b4befe",
    info: "#89dceb",
    add: "#a6e3a1",
    remove: "#f38ba8",
    warn: "#f9e2af",
    faint: "#6c7086",
    edge: "#313244",
    surface: "#181825",
    selection: "#45475a",
  }),
  dracula: defineTheme({
    accent: "#bd93f9",
    accentStrong: "#ff79c6",
    info: "#8be9fd",
    add: "#50fa7b",
    remove: "#ff5555",
    warn: "#f1fa8c",
    faint: "#6272a4",
    edge: "#44475a",
    surface: "#282a36",
    selection: "#44475a",
  }),
  gruvbox: defineTheme({
    accent: "#83a598",
    accentStrong: "#8ec07c",
    info: "#83a598",
    add: "#b8bb26",
    remove: "#fb4934",
    warn: "#fabd2f",
    faint: "#928374",
    edge: "#3c3836",
    surface: "#282828",
    selection: "#504945",
  }),
};

/** Human labels for the picker. */
export const THEME_LABELS: Record<ThemeName, string> = {
  default: "Default",
  nord: "Nord",
  solarized: "Solarized",
  "high-contrast": "High contrast",
  tokyonight: "Tokyo Night",
  catppuccin: "Catppuccin",
  dracula: "Dracula",
  gruvbox: "Gruvbox",
};

// --- custom themes (~/.codepilot/themes/*.json user themes) -----------------
//
// Users drop `<name>.json` files shaped as a ThemeDefinition — the 8 base
// colours required, semantic roles optional (the same derivation that backs
// the built-ins fills them). Files are validated strictly: a malformed theme
// is skipped with a warning and never blocks startup. Custom names may not
// shadow a built-in — silently repainting "nord" would be confusing.

const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const BASE_KEYS = [
  "accent",
  "accentStrong",
  "info",
  "add",
  "remove",
  "warn",
  "faint",
  "edge",
] as const;

const SEMANTIC_KEYS = [
  "textMuted",
  "surface",
  "selection",
  "borderFocus",
  "success",
  "error",
  "diffAddedBg",
  "diffRemovedBg",
  "diffHunk",
  "signal",
  "track",
] as const;

export interface CustomThemeLoadResult {
  /** Validated themes by file basename (without .json). */
  themes: Map<string, TuiPalette>;
  /** One entry per rejected file — surfaced to the user, never fatal. */
  errors: { file: string; reason: string }[];
}

/** Validate one parsed JSON value as a ThemeDefinition. Returns the reason
 * string when invalid. Hex-only: the semantic derivation math (blendHex)
 * parses hex, so palette indices / colour names cannot be accepted here. */
export function validateThemeDefinition(value: unknown): string | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return "theme file must be a JSON object";
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (
      !(BASE_KEYS as readonly string[]).includes(key) &&
      !(SEMANTIC_KEYS as readonly string[]).includes(key)
    ) {
      return `unknown token "${key}" — valid tokens: ${[...BASE_KEYS, ...SEMANTIC_KEYS].join(", ")}`;
    }
  }
  for (const key of BASE_KEYS) {
    const v = obj[key];
    if (typeof v !== "string" || !HEX_COLOR.test(v)) {
      return `base token "${key}" must be a hex colour (#RGB or #RRGGBB)`;
    }
  }
  for (const key of SEMANTIC_KEYS) {
    const v = obj[key];
    if (v !== undefined && (typeof v !== "string" || !HEX_COLOR.test(v))) {
      return `token "${key}" must be a hex colour when present`;
    }
  }
  return null;
}

/** Parse and validate one theme file's text. Exported for tests. */
export function parseCustomTheme(
  text: string,
): { palette: TuiPalette } | { error: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { error: `invalid JSON — ${err instanceof Error ? err.message : String(err)}` };
  }
  const invalid = validateThemeDefinition(value);
  if (invalid) return { error: invalid };
  return { palette: defineTheme(value as ThemeDefinition) };
}

/** Load user themes from a directory (default `~/.codepilot/themes`). Sync +
 * fail-soft: a missing/unreadable directory is simply "no custom themes". */
export function loadCustomThemes(dir: string = defaultThemesDir()): CustomThemeLoadResult {
  const themes = new Map<string, TuiPalette>();
  const errors: { file: string; reason: string }[] = [];
  let files: string[] = [];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort();
  } catch {
    return { themes, errors };
  }
  for (const file of files) {
    const name = file.slice(0, -".json".length);
    if (name.length === 0) continue;
    if ((THEME_NAMES as readonly string[]).includes(name)) {
      errors.push({ file, reason: `"${name}" shadows a built-in theme — rename the file` });
      continue;
    }
    let text: string;
    try {
      text = readFileSync(join(dir, file), "utf-8");
    } catch (err) {
      errors.push({ file, reason: `unreadable — ${err instanceof Error ? err.message : String(err)}` });
      continue;
    }
    const parsed = parseCustomTheme(text);
    if ("error" in parsed) {
      errors.push({ file, reason: parsed.error });
    } else {
      themes.set(name, parsed.palette);
    }
  }
  return { themes, errors };
}

export function defaultThemesDir(home: string = homedir()): string {
  return join(home, ".codepilot", "themes");
}

/** Live registry of loaded custom themes — populated once at startup via
 * `registerCustomThemes`. Kept mutable-module-state on purpose: the palette
 * lookup path (`theme.ts`) is sync and hot, so async discovery cannot happen
 * per render. */
let customThemes: Map<string, TuiPalette> = new Map();
let customThemeErrors: { file: string; reason: string }[] = [];

/** Load + install user themes. Returns the load result so the caller can
 * surface rejected files. Idempotent — later calls replace the registry. */
export function registerCustomThemes(dir?: string): CustomThemeLoadResult {
  const result = loadCustomThemes(dir);
  customThemes = result.themes;
  customThemeErrors = result.errors;
  return result;
}

/** Rejected custom theme files from the last registration, for display. */
export function customThemeLoadErrors(): readonly { file: string; reason: string }[] {
  return customThemeErrors;
}

/** Every selectable theme name — built-ins first, then customs in sorted order. */
export function listThemeNames(): string[] {
  return [...THEME_NAMES, ...[...customThemes.keys()].sort()];
}

/** Resolve a palette by name, custom themes included. Falls back to default
 * for unknown names (a deleted custom file must not crash the session). */
export function resolveTheme(name: string): TuiPalette {
  if ((THEME_NAMES as readonly string[]).includes(name)) {
    return THEMES[name as ThemeName];
  }
  return customThemes.get(name) ?? THEMES.default;
}

/** Display label — built-ins have curated labels, customs use their file name. */
export function themeLabel(name: string): string {
  return (THEME_LABELS as Record<string, string>)[name] ?? name;
}

// --- persistence (a single value at ~/.codepilot/tui-theme) --------------

export function defaultThemePrefPath(home: string = homedir()): string {
  return join(home, ".codepilot", "tui-theme");
}

/** The saved palette name, or "default" when none/unknown. Sync + fail-soft. */
export function loadThemePref(path: string = defaultThemePrefPath()): string {
  try {
    const raw = readFileSync(path, "utf-8").trim();
    return listThemeNames().includes(raw) ? raw : "default";
  } catch {
    return "default";
  }
}

/** Persist the palette name. Fail-soft (a read-only home must not crash). */
export function saveThemePref(name: string, path: string = defaultThemePrefPath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, name, "utf-8");
  } catch {
    /* ignore */
  }
}

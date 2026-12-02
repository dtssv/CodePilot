/**
 * Named TUI palettes — whole-theme token swap mirroring the web's named
 * palettes. Each is one eight-colour `TuiPalette` set (the TUI runs on a single
 * terminal, no light/dark pair). Sync with THEME_NAMES in apps/web/src/surface.ts.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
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
    accent: "#8b7cff",
    accentStrong: "#6d5bf6",
    info: "#4ba3ff",
    add: "#3fb97f",
    remove: "#f0616d",
    warn: "#e8b04a",
    faint: "#6b7386",
    edge: "#2a3142",
    // Explicit: the derivation lands too close to common dark terminal
    // backgrounds for the panel bands to read.
    surface: "#252b3d",
    selection: "#3d3654",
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

// --- persistence (a single value at ~/.codepilot/tui-theme) --------------

export function defaultThemePrefPath(home: string = homedir()): string {
  return join(home, ".codepilot", "tui-theme");
}

/** The saved palette name, or "default" when none/unknown. Sync + fail-soft. */
export function loadThemePref(path: string = defaultThemePrefPath()): ThemeName {
  try {
    const raw = readFileSync(path, "utf-8").trim();
    return (THEME_NAMES as readonly string[]).includes(raw) ? (raw as ThemeName) : "default";
  } catch {
    return "default";
  }
}

/** Persist the palette name. Fail-soft (a read-only home must not crash). */
export function saveThemePref(name: ThemeName, path: string = defaultThemePrefPath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, name, "utf-8");
  } catch {
    /* ignore */
  }
}

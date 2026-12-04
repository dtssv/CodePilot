/**
 * Terminal palette and vocabulary, shared by every TUI component. Body text
 * keeps the terminal's own foreground so it survives light themes. `color` is
 * MUTABLE: `setTheme(name)` reassigns its fields in place, so `color.accent`
 * readers repaint on the next Ink render.
 */

import { listThemeNames, resolveTheme, THEMES, type ThemeName, type TuiPalette } from "./themes.js";

export { THEME_NAMES, THEME_LABELS, type ThemeName, type TuiPalette } from "./themes.js";
export { listThemeNames, themeLabel, customThemeLoadErrors, registerCustomThemes } from "./themes.js";

/** The active palette. Mutated in place by {@link setTheme} so live component
 * reads of `color.*` pick up the new values on the next render. */
export const color: TuiPalette = { ...THEMES.default };

/** Name of the active palette (for a picker's "current" marker). */
export let activeTheme: string = "default";

/**
 * Switch the active palette. Reassigns `color`'s fields in place (keeping the
 * same object reference every component imported) so the next Ink render uses
 * the new colours. Unknown names are ignored. Returns the applied name.
 */
export function setTheme(name: string): string {
  if (!listThemeNames().includes(name)) return activeTheme;
  Object.assign(color, resolveTheme(name));
  activeTheme = name;
  return name;
}

/** Syntax-highlight colors for code blocks (see highlight.ts). */
export const syntax = {
  keyword: "#c792ea",
  string: "#89ca78",
  number: "#f78c6c",
  comment: "#6b7386",
} as const;

/** Brand gradient stops (logo mark, header). */
export const brand = ["#8b7cff", "#5b8dff", "#3fc6ff"] as const;

export const glyph = {
  logo: "✦",
  user: "›",
  assistant: "◆",
  ok: "✓",
  fail: "✗",
  running: "●",
  pending: "○",
  active: "◐",
  retry: "↻",
  compact: "⟳",
  warn: "▲",
  dot: "·",
  arrow: "→",
  bar: "│",
} as const;

// Category/verb labels are shared with the web and CLI renderers (see
// toolMeta in @codepilot/protocol); this module only owns terminal styling.
import { patchTouches, toolCategory } from "@codepilot/protocol/tool-meta";
export {
  CATEGORY_ACTIVE,
  CATEGORY_VERB,
  patchTouches,
  taskFamilyVerb,
  toolActiveVerb,
  toolCategory,
  toolFilePaths,
  toolVerb,
  type PatchTouch,
  type ToolCategory,
} from "@codepilot/protocol/tool-meta";

export function toolTarget(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input !== "object") return oneLine(String(input), 120);
  const o = input as Record<string, unknown>;
  for (const key of ["command", "path", "file_path", "filePath", "notebook_path", "pattern", "query", "url", "objective", "description", "ref"]) {
    const v = o[key];
    if (typeof v === "string" && v.trim() !== "") return oneLine(v, 120);
  }
  if (typeof o.patch === "string") {
    const touches = patchTouches(o.patch);
    if (touches.length > 0) {
      return oneLine(
        touches
          .map((t) => (t.op === "add" ? `+ ${t.path}` : t.op === "delete" ? `− ${t.path}` : t.path))
          .join(" · "),
        120,
      );
    }
  }
  return "";
}

/** Lines added/removed by an edit or write, from its input. */
export function changeCounts(name: string, input: unknown): { added: number; removed: number } | undefined {
  if (!input || typeof input !== "object") return undefined;
  const o = input as Record<string, unknown>;
  const lines = (v: unknown): number => (typeof v === "string" && v !== "" ? v.replace(/\n$/, "").split("\n").length : 0);
  const cat = toolCategory(name);
  if (cat === "write" && typeof o.content === "string") return { added: lines(o.content), removed: 0 };
  if (typeof o.patch === "string") {
    let added = 0;
    let removed = 0;
    for (const line of o.patch.split(/\r?\n/)) {
      if (line.startsWith("*** ") || line.startsWith("@@")) continue;
      if (line.startsWith("+") && !line.startsWith("+++")) added++;
      else if (line.startsWith("-") && !line.startsWith("---")) removed++;
    }
    if (added > 0 || removed > 0) return { added, removed };
  }
  if (cat === "edit") {
    const before = o.search ?? o.old_string ?? o.old_str;
    const after = o.replace ?? o.new_string ?? o.new_str;
    if (typeof before === "string" || typeof after === "string") return { added: lines(after), removed: lines(before) };
  }
  return undefined;
}

export function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  const m = Math.floor(ms / 60_000);
  return `${m}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** `~/…` for paths under home. */
export function shortPath(p: string, home = process.env.HOME ?? ""): string {
  return home && (p === home || p.startsWith(`${home}/`)) ? `~${p.slice(home.length)}` : p;
}

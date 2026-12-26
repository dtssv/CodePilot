// Title-bar and native-menu presentation helpers for the main window. Kept
// electron-free so both the overlay colors and the menu labels stay unit-testable
// and the window wiring in main.ts stays within its size budget.

export const TITLE_BAR_HEIGHT = 40;

export interface TitleBarColors {
  color: string;
  symbolColor: string;
}

export function titleBarColors(theme: "light" | "dark"): TitleBarColors {
  return theme === "dark"
    ? { color: "#0b0c0e", symbolColor: "#eceef1" }
    : { color: "#f5f6f8", symbolColor: "#1a1c1f" };
}

/** Accept a theme name or an explicit `{ color, symbolColor }` pair; anything
 * malformed returns null so the caller keeps the current overlay colors. */
export function parseTitleBarTheme(raw: unknown): TitleBarColors | null {
  if (raw === "light" || raw === "dark") return titleBarColors(raw);
  if (!raw || typeof raw !== "object") return null;
  const color = (raw as { color?: unknown }).color;
  const symbolColor = (raw as { symbolColor?: unknown }).symbolColor;
  if (typeof color !== "string" || typeof symbolColor !== "string") return null;
  if (!/^#[0-9a-fA-F]{6}$/.test(color) || !/^#[0-9a-fA-F]{6}$/.test(symbolColor)) return null;
  return { color, symbolColor };
}

export interface MenuCopy {
  file: string;
  edit: string;
  view: string;
  window: string;
  help: string;
  settings: string;
  updates: string;
  lan: string;
}

export function menuCopy(locale: string): MenuCopy {
  const zh = locale.toLowerCase().startsWith("zh");
  return zh
    ? {
        file: "文件",
        edit: "编辑",
        view: "视图",
        window: "窗口",
        help: "帮助",
        settings: "设置…",
        updates: "检查更新…",
        lan: "允许局域网访问（手机远程控制）",
      }
    : {
        file: "File",
        edit: "Edit",
        view: "View",
        window: "Window",
        help: "Help",
        settings: "Settings…",
        updates: "Check for Updates…",
        lan: "Allow LAN Access (phone remote control)",
      };
}

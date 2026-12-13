/**
 * Theme and editor-mode commands. Split from commandHandlers.ts.
 */

import type { CommandResult } from "../commands.js";
import type { SlashCommandHost, SlashCommandOutcome } from "./slashTypes.js";
import { activeTheme } from "../theme.js";
import { THEME_NAMES, customThemeLoadErrors, listThemeNames, themeLabel } from "../themes.js";

export async function handlePickTheme(
  result: Extract<CommandResult, { kind: "pick-theme" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.setSelectOverlay({
    title:
      "/theme  (colour palette)" +
      (customThemeLoadErrors().length > 0
        ? `  — ${customThemeLoadErrors().length} custom file(s) skipped (see stderr)`
        : ""),
    current: activeTheme,
    options: listThemeNames().map((name) => ({
      value: name,
      label: themeLabel(name),
      description:
        name === "default"
          ? "built-in CodePilot palette"
          : (THEME_NAMES as readonly string[]).includes(name)
            ? `${name} colours`
            : "custom — ~/.codepilot/themes",
    })),
    onPick: (name) => {
      host.setSelectOverlay(null);
      host.applyTheme(name);
    },
  });
  return { kind: "done" };
}

export async function handleSetTheme(
  result: Extract<CommandResult, { kind: "set-theme" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.applyTheme(result.name);
  return { kind: "done" };
}

export async function handleSetVim(
  result: Extract<CommandResult, { kind: "set-vim" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.applyVim(result.enabled);
  return { kind: "done" };
}

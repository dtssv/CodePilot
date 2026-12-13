/**
 * Slash-command dispatch: parse → registry lookup → invoke. The 70 handler
 * implementations live in the handlers*.ts domain modules wired through
 * commandRegistry.ts (data-driven dispatch — the giant switch
 * this file used to hold was split in the grandfathered-file decomposition).
 * Types are re-exported from slashTypes.ts so consumer imports stay stable.
 */

import { isCommand, runCommandWithCustom } from "../commands.js";
import { SLASH_HANDLERS, handleDefault } from "./commandRegistry.js";
import type { SlashCommandHost, SlashCommandOutcome } from "./slashTypes.js";

export type {
  SlashCommandDone,
  SlashCommandPrompt,
  SlashCommandOutcome,
  SelectOverlayState,
  TextOverlayState,
  SlashCommandHost,
} from "./slashTypes.js";
export { turnTouchedPaths, pathsMatch } from "./handlersShared.js";

export async function executeSlashCommand(
  text: string,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome | null> {
  if (!isCommand(text)) return null;
  const result = runCommandWithCustom(text, { controller: host.controller, cwd: host.cwd }, host.customCommands);
  const handler = SLASH_HANDLERS[result.kind];
  if (!handler) return handleDefault(result, host);
  return handler(result, host);
}

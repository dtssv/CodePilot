/**
 * Slash-command dispatch: parse → registry lookup → invoke. Handler
 * implementations live in handlers*.ts domain modules wired through
 * commandRegistry.ts.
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

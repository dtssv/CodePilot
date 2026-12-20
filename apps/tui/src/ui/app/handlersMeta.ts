/**
 * Parser-plumbing outcomes: noop/system/help/unknown/submit/user-bash/custom-command. Split from commandHandlers.ts.
 */

import type { CommandResult } from "../commands.js";
import type { SlashCommandHost, SlashCommandOutcome } from "./slashTypes.js";

export async function handleNoop(
  result: Extract<CommandResult, { kind: "noop" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  return { kind: "done" };
}

export async function handleSystem(
  result: Extract<CommandResult, { kind: "system" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.dispatch({ type: "set-notice", text: result.text });
  return { kind: "done" };
}

export async function handleHelp(
  result: Extract<CommandResult, { kind: "help" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.setShowHelp(true);
  return { kind: "done" };
}

export async function handleUnknownCommand(
  result: Extract<CommandResult, { kind: "unknown-command" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.dispatch({ type: "set-notice", text: `Unknown command: /${result.name}. Try /help.` });
  return { kind: "done" };
}

export async function handleSubmitPrompt(
  result: Extract<CommandResult, { kind: "submit-prompt" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  return { kind: "prompt", text: result.text, ...(result.displayAs ? { displayAs: result.displayAs } : {}) };
}

export async function handleUserBash(
  result: Extract<CommandResult, { kind: "user-bash" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.dispatch({ type: "set-notice", text: `Running: ${result.command}` });
  void (async () => {
    try {
      const session = host.session as unknown as {
        turns?: {
          runUserBash?: (cmd: string, opts?: { excludeFromContext?: boolean }) => Promise<unknown>;
        };
      };
      if (typeof session.turns?.runUserBash !== "function") {
        host.dispatch({ type: "set-notice", text: "shell execution unavailable for this session" });
        return;
      }
      await session.turns!.runUserBash!(result.command, { excludeFromContext: result.excludeFromContext });
    } catch (err: unknown) {
      host.dispatch({
        type: "set-notice",
        text: `! command failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  })();
  return { kind: "done" };
}

export async function handleBrowserDirect(
  result: Extract<CommandResult, { kind: "browser-direct" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  host.dispatch({ type: "set-notice", text: `Browser: ${result.line}` });
  void (async () => {
    try {
      const session = host.session as unknown as {
        turns?: {
          runBrowserDirect?: (line: string) => Promise<unknown>;
        };
      };
      if (typeof session.turns?.runBrowserDirect !== "function") {
        host.dispatch({ type: "set-notice", text: "browser control unavailable for this session" });
        return;
      }
      await session.turns!.runBrowserDirect!(result.line);
    } catch (err: unknown) {
      host.dispatch({
        type: "set-notice",
        text: `/browser failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  })();
  return { kind: "done" };
}

export async function handleCustomCommand(
  result: Extract<CommandResult, { kind: "custom-command" }>,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  // A custom slash command: send the rendered prompt to the
  // host.session. Apply optional model + allowed-tools overrides for
  // this turn only (turn-scoped override semantics — the host.session clears
  // them in prompt's finally block). MCP prompt commands expand via
  // prompts/get before the turn.
             try {
               let promptText = result.prompt;
               if (result.mcpPrompt) {
                 const { expandMcpPromptCommand } = await import("@codepilot/core");
                 const mcp = host.session.introspection.getMcpManager();
                 if (!mcp) {
                   host.dispatch({
                     type: "set-notice",
                     text: `MCP not ready — cannot expand /${result.commandName}`,
                   });
                   return { kind: "done" };
                 }
                 promptText = await expandMcpPromptCommand(
                   {
                     name: result.commandName,
                     description: "",
                     path: "",
                     source: "mcp",
                     body: "",
                     mcpPrompt: result.mcpPrompt,
                   },
                   result.args ?? "",
                   mcp,
                 );
               }
               if (result.model || result.allowedTools) {
                 host.session.meta.setTurnOverrides({
                   model: result.model,
                   allowedTools: result.allowedTools,
                 });
               }
               host.dispatch({ type: "set-busy", busy: true });
               host.dispatch({ type: "set-status", status: "thinking" });
               const overrideNote =
                 result.model && result.allowedTools
                   ? ` (model: ${result.model}, tools: ${result.allowedTools.join(", ")})`
                   : result.model
                     ? ` (model: ${result.model})`
                     : result.allowedTools
                       ? ` (tools: ${result.allowedTools.join(", ")})`
                       : "";
               host.dispatch({
                 type: "set-notice",
                 text: `/${result.commandName}${overrideNote}`,
               });
               await host.session.turns.prompt(promptText);
             } catch (err: unknown) {
               host.dispatch({
                 type: "set-notice",
                 text: `Custom command failed: ${err instanceof Error ? err.message : String(err)}`,
               });
             } finally {
               host.dispatch({ type: "set-busy", busy: false });
               host.dispatch({ type: "set-status", status: "idle" });
             }
             return { kind: "done" };
}

export async function handleDefault(
  result: CommandResult,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome> {
  // The original switch verified exhaustion here; the registry now carries
      // that weight — see the coverage test asserting every kind has a handler.
      const _exhaustive: never = result as never;
  void _exhaustive;
  return { kind: "done" };
}

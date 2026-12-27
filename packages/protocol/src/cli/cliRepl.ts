/**
 * Interactive REPL command. Split from cli/run.ts.
 */

import * as readline from "node:readline";
import {
  createSession,
  killAllJobs,
  listSelectableModels,
  loadConfig,
  resolveModelTarget,
  type AgentMode,
  type PermissionDecision,
  type PermissionMode,
} from "@codepilot/core";
import { describe } from "./args.js";
import { headlessHelpText } from "./cliRunOneshot.js";
import { AssistantBuffer, renderEventText, safeJson, truncate } from "./cliRunShared.js";

// ---------- interactive REPL ----------

/**
 * `codepilot` / `codepilot chat` / `codepilot repl`: multi-turn interactive
 * conversation over stdio (readline + the `run` event renderer). Slash
 * commands: /mode, /model, /clear, /help, /exit. Ctrl+D exits.
 */
export async function cmdRepl(positional: string[], flags: Record<string, string | boolean>): Promise<number> {
  const cwd = (flags.cwd as string | undefined) ?? process.cwd();
  const stderr_ = process.stderr;

  const attached = await tryAttachToLiveServe(flags, positional, cwd, stderr_);
  if (attached !== undefined) return attached;

  let config: Awaited<ReturnType<typeof loadConfig>> | undefined;
  try {
    config = await loadConfig(cwd);
  } catch {
    config = undefined;
  }
  if (flags.provider) {
    config = {
      ...(config ?? {}),
      provider: flags.provider as "anthropic" | "openai" | "copilot",
    };
  }
  const flagModel = flags.model as string | undefined;
  if (flagModel) config = { ...(config ?? {}), model: flagModel };

  // Interactive mode: prefer an explicit --permission-mode / --yolo, else the
  // project/user config's permissionMode, else "ask" so writes still need
  // approval on a fresh install.
  const mode = (flags["permission-mode"] as PermissionMode | undefined) ?? null;
  const yolo = flags.yolo === true || mode === "yolo";
  const permissionMode: PermissionMode = yolo ? "yolo" : (mode ?? config?.permissionMode ?? "ask");

  // An initial prompt passed as a positional arg (e.g. `codepilot chat "hi"`)
  // is sent on the first turn, then we drop into the read loop.
  const initialPrompt = positional.join(" ").trim() || undefined;

  const session = await createReplSession(cwd, config, flagModel, permissionMode, stderr_);

  stderr_.write(
    `[codepilot] session=${session.id} cwd=${cwd} mode=${permissionMode}\n` +
      `Type a message and press Enter. /help for commands, Ctrl+C to cancel a turn, Ctrl+D to exit.\n`,
  );

  // Stream session events to the terminal as they arrive.
  const renderedMsgIds = new Set<string>();
  const assistantBuf = new AssistantBuffer();
  let history = 0;
  try {
    history = session.history.getEvents().length;
  } catch {
    history = 0;
  }
  const unsub = session.subscribe((e) => {
    if (history > 0) {
      history--;
      return;
    }
    if (e.type === "message_delta") renderedMsgIds.add(e.messageId);
    const alreadyStreamed = e.type === "message" && renderedMsgIds.has(e.id);
    renderEventText(e, stderr_, alreadyStreamed);
    if (e.type === "message_delta" && e.delta.type === "text") assistantBuf.push(e.delta.text);
    else if (e.type === "message" && e.role === "assistant" && !alreadyStreamed) {
      for (const b of e.content) if (b.type === "text") assistantBuf.push(b.text);
      assistantBuf.sealFinal();
    }
  });

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
    prompt: "› ",
    history: [],
    terminal: process.stderr.isTTY,
  });

  let busy = false;

  const setBusy = (b: boolean): void => {
    busy = b;
    if (b) rl.pause();
    else rl.resume();
  };

  const sendPrompt = async (text: string): Promise<void> => {
    setBusy(true);
    assistantBuf.reset();
    try {
      await session.turns.prompt(text);
      assistantBuf.sealFinal();
    } catch (err) {
      stderr_.write(`\n[codepilot] error: ${err instanceof Error ? err.message : String(err)}\n`);
    } finally {
      setBusy(false);
      stderr_.write("\n");
      rl.prompt();
    }
  };

  const handleLine = createReplLineHandler({
    rl,
    session,
    stderr_,
    sendPrompt,
  });

  let currentLine: Promise<void> = Promise.resolve();
  rl.on("line", (raw) => {
    // Chain lines so they run serially; track the tail so close can wait.
    currentLine = currentLine.then(
      () => handleLine(raw),
      () => handleLine(raw),
    );
  });
  rl.on("close", () => {
    /* closing the interface resolves the await below and exits */
  });
  // Ctrl+C (SIGINT): cancel the current turn if busy, else exit. readline
  // emits SIGINT rather than closing on Ctrl+C by default.
  rl.on("SIGINT", () => {
    if (busy) {
      try {
        session.lifecycle.cancel();
        stderr_.write("\n[cancelling…]\n");
      } catch {
        /* ignore */
      }
    } else {
      rl.close();
    }
  });

  rl.resume();
  rl.prompt();

  // Fire the initial prompt, if any, then wait for the REPL to close.
  if (initialPrompt) {
    void sendPrompt(initialPrompt);
  }

  await new Promise<void>((resolve) => {
    rl.on("close", () => resolve());
  });
  // Wait for any in-flight line handler to finish before tearing down, so
  // an async slash command (e.g. /mode) piped right before EOF still gets
  // to print its result.
  await currentLine.catch(() => {});

  unsub();
  try {
    await session.lifecycle.dispose();
  } catch {
    /* ignore */
  }
  // Process exit (not turn cancel): stop background servers started this run.
  await killAllJobs().catch(() => {});
  return 0;
}

// If a `serve` is already running locally, attach to it as a client so this
// terminal follows the SAME live sessions the web/other clients drive —
// rather than starting a second, independent in-process engine. `--local`
// forces the standalone engine; `--no-attach` is a synonym.
async function tryAttachToLiveServe(
  flags: Record<string, string | boolean>,
  positional: string[],
  cwd: string,
  stderr_: typeof process.stderr,
): Promise<number | undefined> {
  const forceLocal = flags.local === true || flags["no-attach"] === true;
  if (forceLocal || positional.length !== 0) return undefined;
  try {
    const { readLiveServeInfo } = await import("../serveInfo.js");
    const info = await readLiveServeInfo();
    if (!info) return undefined;
    const { cmdConnect } = await import("../cliConnect.js");
    const following = typeof flags.session === "string" || flags.attach === true;
    stderr_.write(
      following
        ? `[chat] found a running serve at ${info.url} — following an existing session. Pass --local for a separate engine.\n`
        : `[chat] found a running serve at ${info.url} — starting a new session on it (use --session <id> or --attach to follow an existing one; --local for a separate engine).\n`,
    );
    return cmdConnect({
      url: info.url,
      token: info.token || undefined,
      sessionId: flags.session as string | undefined,
      fresh: flags.new === true,
      attachNewest: flags.attach === true,
      cwd,
    });
  } catch {
    /* fall through to in-process engine */
    return undefined;
  }
}

async function createReplSession(
  cwd: string,
  config: Awaited<ReturnType<typeof loadConfig>> | undefined,
  flagModel: string | undefined,
  permissionMode: PermissionMode,
  stderr_: typeof process.stderr,
) {
  return createSession({
    cwd,
    config: { ...(config ?? {}), permissionMode },
    model: flagModel,
    onPermissionRequest: async (req) => {
      // Interactive: prompt on stderr and read a yes/no/always answer. The
      // main readline interface is paused while a prompt runs, so we use a
      // throwaway interface on the same stdin.
      stderr_.write(
        `\n[permission] ${req.toolName} — ${req.reason}\n` +
          `  input: ${truncate(safeJson(req.input), 200)}\n` +
          `  allow once (y), always this session (a), always project (p), always global (g), deny (n)? `,
      );
      const prl = readline.createInterface({
        input: process.stdin,
        output: process.stderr,
      });
      let decision: PermissionDecision = "deny";
      try {
        const ans = await new Promise<string>((resolve) => {
          prl.question("", (answer) => resolve(answer));
        });
        const a = ans.trim().toLowerCase();
        if (a.startsWith("p")) decision = "always-project";
        else if (a.startsWith("g")) decision = "always-user";
        else if (a.startsWith("a")) decision = "always";
        else if (a.startsWith("y") || a === "") decision = "allow";
      } catch {
        decision = "deny";
      } finally {
        prl.close();
      }
      stderr_.write("\n");
      return decision;
    },
  });
}

function createReplLineHandler(input: {
  rl: readline.Interface;
  session: Awaited<ReturnType<typeof createSession>>;
  stderr_: typeof process.stderr;
  sendPrompt: (text: string) => Promise<void>;
}): (raw: string) => Promise<void> {
  const { rl, session, stderr_, sendPrompt } = input;
  return async (raw: string): Promise<void> => {
    const line = raw.trim();
    if (line.length === 0) {
      rl.prompt();
      return;
    }
    // Pause input while handling so piped/typed lines don't race the async
    // work below; resumed by the prompt at each exit point.
    rl.pause();
    try {
      if (line.startsWith("/")) {
        const [cmd, ...rest] = line.slice(1).split(/\s+/);
        const arg = rest.join(" ").trim();
        switch (cmd) {
          case "exit":
          case "quit":
            rl.close();
            return;
          case "help":
          case "?":
            stderr_.write(headlessHelpText());
            break;
          case "mode": {
            const m = arg as AgentMode;
            if (m === "chat" || m === "plan" || m === "agent") {
              try {
                await session.modes.setAgentMode(m);
                stderr_.write(`[mode] ${m}\n`);
              } catch (err) {
                stderr_.write(`[mode] failed: ${describe(err)}\n`);
              }
            } else {
              stderr_.write("[mode] usage: /mode <chat|plan|agent>\n");
            }
            break;
          }
          case "model": {
            if (!arg) {
              const models = listSelectableModels(session.meta.getConfig());
              if (models.length === 0) {
                stderr_.write("[model] no selectable models — configure providers in ~/.codepilot/config.json\n");
              } else {
                for (const m of models.filter((x) => x.kind === "chat")) {
                  const mark =
                    m.model === session.models.getModel() && (session.models.getProviderId() === undefined || m.providerId === session.models.getProviderId())
                      ? "*"
                      : " ";
                  stderr_.write(`${mark} ${m.id}\t${m.providerLabel}\n`);
                }
              }
              break;
            }
            try {
              const resolved = resolveModelTarget(session.meta.getConfig(), arg);
              await session.models.setModel(resolved.model, resolved.providerId);
              const pid = session.models.getProviderId();
              stderr_.write(`[model] ${pid ? `${pid}/` : ""}${session.models.getModel()}\n`);
            } catch (err) {
              stderr_.write(`[model] failed: ${describe(err)}\n`);
            }
            break;
          }
          case "provider": {
            if (!arg) {
              stderr_.write("[provider] usage: /provider <id>\n");
              break;
            }
            try {
              await session.models.setProvider(arg);
              stderr_.write(`[provider] ${session.models.getProviderId() ?? arg} · ${session.models.getModel()}\n`);
            } catch (err) {
              stderr_.write(`[provider] failed: ${describe(err)}\n`);
            }
            break;
          }
          case "clear": {
            // Clear the visible terminal; the transcript in core is untouched.
            stderr_.write("\x1B[2J\x1B[H");
            break;
          }
          default:
            stderr_.write(`Unknown command: /${cmd}. Try /help.\n`);
            break;
        }
        rl.resume();
        rl.prompt();
        return;
      }
      // Real prompt: resume is handled in sendPrompt's finally.
      rl.resume();
      await sendPrompt(line);
    } catch (err) {
      stderr_.write(`[codepilot] error: ${describe(err)}\n`);
      rl.resume();
      rl.prompt();
    }
  };
}

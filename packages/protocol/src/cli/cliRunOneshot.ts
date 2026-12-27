/**
 * One-shot headless commands: agent/run/goal. Split from cli/run.ts.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { classifyStopReasonExit } from "@codepilot/contracts/exitCodes.js";
import {
  type AgentFactoryOptions,
  applyProviderAndModel,
  createSession,
  defaultAgentFactory,
  killAllJobs,
  loadConfig,
  resolveModelTarget,
  runGoal,
  runHeadless,
  type Session,
  useProvider,
} from "@codepilot/core";
import { detectWebRoot } from "../agentApp.js";
import { startWebSocketServer } from "../ws.js";
import { AssistantBuffer, renderEventText, resolveGoalFlags, resolveRunFlags } from "./cliRunShared.js";

export async function cmdAgent(positional: string[], flags: Record<string, string | boolean>): Promise<number> {
  const cwd = resolve(positional[0] ?? (typeof flags.cwd === "string" ? flags.cwd : process.cwd()));
  if (!existsSync(cwd)) {
    process.stderr.write(`agent: no such directory: ${cwd}\n`);
    return 2;
  }
  const webRoot = typeof flags["web-root"] === "string" ? flags["web-root"] : detectWebRoot("agent");
  if (!webRoot) return 2;
  const portFlag = flags.port;
  const port = typeof portFlag === "string" ? Number(portFlag) : 0;
  if (!Number.isInteger(port)) {
    process.stderr.write(`invalid --port: ${String(portFlag)}\n`);
    return 2;
  }

  const { agentPageUrl, openAgentWindow } = await import("../agentApp.js");
  const handle = await startWebSocketServer({
    port,
    host: "127.0.0.1",
    staticRoot: webRoot,
    defaultCwd: cwd,
  });
  const url = agentPageUrl(handle.host, handle.port, handle.token, cwd);

  let closed: Promise<void> = new Promise(() => {});
  if (flags["no-open"] === true) {
    process.stdout.write(`${url}\n`);
  } else {
    const win = openAgentWindow(url);
    closed = win.closed;
    process.stderr.write(
      win.kind === "app"
        ? `[agent] opened in ${win.browser} — close the window to stop\n`
        : `[agent] opened in your browser — press Ctrl+C to stop\n[agent] ${url}\n`,
    );
  }
  process.stderr.write(`[agent] working in ${cwd}\n`);

  await new Promise<void>((done) => {
    const stop = (): void => {
      void handle.close().then(done, () => done());
    };
    void closed.then(stop);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  return 0;
}

/** The REPL's own command set — this surface runs the headless engine without
 * pickers, so it lists only what the switch below actually dispatches. */
export function headlessHelpText(): string {
  return [
    "Commands — optional arguments are shown in [ ].",
    "",
    "  /model                    list selectable models for this provider",
    "  /model <name>             switch model on the current provider",
    "  /model <provider>/<model> switch model, any configured provider",
    "  /provider <id>            switch provider preset",
    "  /mode <chat|plan|agent>   set collaboration mode",
    "       chat   read-only Q&A; no edits, no shell",
    "       plan   read-only, then the model produces a plan",
    "       agent  full autonomy (default)",
    "  /clear                    clear the screen (transcript is kept)",
    "  /help                     show this help (also /?)",
    "  /exit                     exit (also /quit, Ctrl+D)",
    "",
    "Anything not starting with / is sent to the model as a prompt.",
    "",
  ].join("\n");
}

export async function cmdRun(positional: string[], flags: Record<string, string | boolean>): Promise<number> {
  const task = positional.join(" ").trim();
  if (!task) {
    process.stderr.write("run: missing <task>\n");
    return 2;
  }
  let opts: ReturnType<typeof resolveRunFlags>;
  try {
    opts = resolveRunFlags(flags);
  } catch (err) {
    process.stderr.write(`run: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  const cwd = opts.cwd ?? process.cwd();
  const stderr_ = process.stderr;
  const stdout_ = process.stdout;
  const machine = opts.format !== undefined;
  const allowedTools =
    typeof flags["allowed-tools"] === "string"
      ? (flags["allowed-tools"] as string)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

  let config: Awaited<ReturnType<typeof loadConfig>> | undefined;
  try {
    config = await loadConfig(cwd);
  } catch {
    config = undefined;
  }
  // `--provider` may be a base type (anthropic/openai/copilot) OR a named
  // preset id from config.providers (e.g. "custom-openai"). A preset must be
  // expanded into provider/apiKey/baseURL, else the engine falls back to the
  // Anthropic default and fails with "missing API key".
  const presets = (config as { providers?: Record<string, unknown> | undefined } | undefined)?.providers ?? {};
  if (opts.provider && opts.provider in presets) {
    config = useProvider(config ?? {}, opts.provider);
  } else if (opts.provider) {
    config = {
      ...(config ?? {}),
      provider: opts.provider as "anthropic" | "openai" | "copilot",
    };
  }
  if (opts.model) {
    const target = resolveModelTarget(config ?? {}, opts.model);
    const applied = applyProviderAndModel(config ?? {}, target.providerId, opts.model);
    config = applied.config;
  }

  const assistantBuf = new AssistantBuffer();
  const effectiveMaxTurns = opts.maxTurns ?? config?.maxTurns;
  const session = await createSession({
    cwd,
    config: {
      ...(config ?? {}),
      permissionMode: opts.permissionMode,
      ...(effectiveMaxTurns !== undefined ? { maxTurns: effectiveMaxTurns } : {}),
    },
    model: opts.model,
    ...(opts.resume ? { sessionId: opts.resume } : {}),
    ...(opts.responseFormat ? { responseFormat: opts.responseFormat } : {}),
    ...(machine
      ? {
          agentFactory: (factoryOpts: AgentFactoryOptions | undefined) => defaultAgentFactory({ ...factoryOpts, headless: true }),
        }
      : {}),
    onPermissionRequest: async (req) => {
      // Non-interactive fallback: when a tool needs approval we can't get, deny
      // and note it. Machine formats keep stdout clean for the contract, so the
      // note goes to stderr there too.
      const note = `permission denied (non-interactive): ${req.toolName} — ${req.reason}\n`;
      if (!opts.quiet) stderr_.write(`\n${note}`);
      // If --yolo, honor it (we kept the mode='yolo' flag separately).
      if (opts.yolo) return "allow";
      return "deny";
    },
  });

  if (!opts.quiet && !machine) {
    stderr_.write(`[codepilot] session=${session.id} cwd=${cwd} mode=${opts.permissionMode}\n`);
  }

  // Machine formats (text / json / stream-json) use the shared headless
  // contract so this entry point's output matches every other non-interactive
  // surface byte-for-byte. The legacy boolean `--json` is an alias for
  // stream-json (see resolveRunFlags).
  if (machine) {
    let result: Awaited<ReturnType<typeof runHeadless>>;
    try {
      result = await runHeadless({
        session,
        prompt: task,
        format: opts.format!,
        allowedTools,
        write: (line) => void stdout_.write(line),
      });
    } finally {
      try {
        await session.lifecycle.dispose();
      } catch {
        /* ignore */
      }
      await killAllJobs().catch(() => {});
    }
    return result.exit_code;
  }

  // Human text path: render events to stderr, keeping stdout clean.
  // Subscribe BEFORE prompt so events aren't missed. Session.subscribe replays
  // history (per core contract); we ignore history by only keeping events that
  // arrive after subscription. Implementation detail: we read the head offset.
  let history = 0;
  try {
    history = session.history.getEvents().length;
  } catch {
    history = 0;
  }
  // Message ids whose text already arrived via deltas — the final `message`
  // event for these must not be rendered/buffered again (would duplicate text).
  const streamedIds = new Set<string>();
  // Exit-code evidence, accumulated incrementally as the classify-relevant
  // frames stream by (see contracts/exitCodes for the table semantics).
  const frames = {
    budgetExceeded: false,
    providerFailure: false,
    permissionDenied: false,
    producedOutput: false,
  };
  const unsub = session.subscribe((e) => {
    if (history > 0) {
      history--;
      return;
    }
    if (e.type === "budget_exceeded") frames.budgetExceeded = true;
    else if (e.type === "attempt" && (e as { failureKind?: unknown | undefined }).failureKind !== undefined) frames.providerFailure = true;
    else if (e.type === "permission_decision" && (e as { decision?: unknown | undefined }).decision === "deny") frames.permissionDenied = true;
    if (e.type === "message_delta") streamedIds.add(e.messageId);
    const alreadyStreamed = e.type === "message" && streamedIds.has(e.id);
    if (!opts.quiet) renderEventText(e, stderr_, alreadyStreamed);
    if (e.type === "message_delta" && e.delta.type === "text") {
      assistantBuf.push(e.delta.text);
    } else if (e.type === "message" && e.role === "assistant") {
      if (!alreadyStreamed) {
        for (const b of e.content) {
          if (b.type === "text") assistantBuf.push(b.text);
        }
      }
      assistantBuf.sealFinal();
    }
  });

  let failed = false;
  let stopReason: string | undefined;
  try {
    await session.turns.prompt(task);
    // After prompt completes, mark the buffered text as the final answer.
    assistantBuf.sealFinal();
    stopReason = session.turns.lastStopReason();
  } catch (err) {
    failed = true;
    const msg = err instanceof Error ? err.message : String(err);
    stderr_.write(`\n[codepilot] error: ${msg}\n`);
  } finally {
    unsub();
    try {
      await session.lifecycle.dispose();
    } catch {
      /* ignore */
    }
    await killAllJobs().catch(() => {});
  }

  // Trailing newline so the final answer sits on its own line.
  if (assistantBuf.snapshot().trim().length > 0) stderr_.write("\n");
  frames.producedOutput = assistantBuf.snapshot().trim().length > 0;
  return classifyStopReasonExit(stopReason, { ...frames, failed });
}

export async function cmdGoal(positional: string[], flags: Record<string, string | boolean>): Promise<number> {
  const objective = positional.join(" ").trim();
  if (!objective) {
    process.stderr.write("goal: missing <objective>\n");
    return 2;
  }
  const opts = resolveGoalFlags(flags);
  const cwd = opts.cwd ?? process.cwd();
  const stderr_ = process.stderr;
  const stdout_ = process.stdout;
  // The goal command emits its own round-event NDJSON when any machine format
  // is requested (`--json` or `--output-format json|stream-json`).
  const json = opts.format !== undefined;
  const writer = json ? stdout_ : stderr_;

  let config: Awaited<ReturnType<typeof loadConfig>> | undefined;
  try {
    config = await loadConfig(cwd);
  } catch {
    config = undefined;
  }
  if (opts.provider) {
    config = {
      ...(config ?? {}),
      provider: opts.provider as "anthropic" | "openai" | "copilot",
    };
  }
  if (opts.model) {
    config = { ...(config ?? {}), model: opts.model };
  }

  const onPermissionRequest = async (req: { toolName: string; reason: string; input: unknown; requestId: string }) => {
    const note = `permission denied (non-interactive): ${req.toolName} — ${req.reason}\n`;
    if (json) {
      writer.write(`${JSON.stringify({ type: "permission_denied", ...req })}\n`);
    } else if (!opts.quiet) {
      stderr_.write(`\n${note}`);
    }
    if (opts.yolo) return "allow" as const;
    return "deny" as const;
  };

  const onRound = json
    ? (round: number, status: string) => {
        stdout_.write(`${JSON.stringify({ type: "round", round, status })}\n`);
      }
    : (round: number, status: string) => {
        stderr_.write(`[round ${round}] ${status}\n`);
      };

  let session: Session | undefined;
  try {
    const result = await runGoal(
      {
        cwd,
        config: opts.maxTurns !== undefined ? { ...(config ?? {}), maxTurns: opts.maxTurns } : config,
        objective,
        maxRounds: opts.maxRounds,
        maxStalls: opts.maxStalls,
        onRound,
        onPermissionRequest,
      },
      createSession,
    );
    if (json) {
      stdout_.write(`${JSON.stringify({ type: "result", ...result })}\n`);
    } else {
      stderr_.write(`[goal] ${result.status}${result.reason ? `: ${result.reason}` : ""}\n`);
    }
    return result.status === "completed" ? 0 : 1;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (json) {
      stdout_.write(`${JSON.stringify({ type: "error", message: msg })}\n`);
    } else {
      stderr_.write(`[goal] error: ${msg}\n`);
    }
    return 1;
  } finally {
    // Job teardown: the goal's cwd-scoped jobs drain even when the run errors.
    await killAllJobs().catch(() => {});
    if (session) {
      try {
        await session.lifecycle.dispose();
      } catch {
        /* ignore */
      }
    }
  }
}

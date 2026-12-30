#!/usr/bin/env node
/**
 * CodePilot TUI — CLI entry.
 *
 * Parses argv, loads core config, creates a session, and mounts the Ink TUI.
 * If a positional prompt is given, it's submitted once the UI is ready.
 */
// Must be the first import: sets the unified-binary marker before the protocol
// CLI module evaluates, so its self-exec guard stays off in this binary.
import "./unifiedMarker.js";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clearExitReason, consumeExitReason, installProcessGuards, writeExitReason } from "@codepilot/core";
import { BUILD_TIME, buildInfoPayload } from "@codepilot/protocol/build-info";
import { cmdRun, runProtocolCli } from "@codepilot/protocol/cli";
import { render } from "ink";
import React from "react";
import { CLI_COMMANDS, type ParsedArgs, parseArgs, parseConfigPatch } from "./cliArgs.js";
import { HELP } from "./cliHelp.js";
import { createMockSession } from "./dev/mockSession.js";
import { t } from "./i18n.js";
import { installStderrCapture } from "./stderrCapture.js";
import { App as AppUI } from "./ui/App.js";
import { createCaretStdout } from "./ui/caret.js";
import { createGoalBridge, createPermissionBridge, createQuestionBridge } from "./ui/controller.js";
import { createMouseStdin, MOUSE_OFF, MOUSE_ON } from "./ui/mouse.js";
import { pasteReassemblingStdin } from "./ui/pasteStdin.js";
import { Spinner } from "./ui/Spinner.js";
import { wrapSynchronizedStdout } from "./ui/synchronizedOutput.js";
import { type TrustAnswer, TrustPrompt } from "./ui/TrustPrompt.js";
import { VERSION } from "./version.js";

installProcessGuards();

export { type ParsedArgs, parseArgs, parseConfigPatch };

/**
 * Read all of stdin as a string. Resolves to "" when stdin is a TTY (no
 * piped input). Used by --print mode to accept prompts piped via stdin:
 * echo "review this" | codepilot-tui -p --output-format json
 */
function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    // When stdin is a TTY (no pipe), resolve immediately with "" so the
    // caller can fall back to a positional prompt or error out.
    if (process.stdin.isTTY) {
      resolve("");
      return;
    }
    let data = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
    // Safety: if nothing ever ends the stream, resolve after 10s so we
    // don't hang forever in CI environments that don't close stdin.
    setTimeout(() => resolve(data), 10_000).unref?.();
  });
}

/**
 * `codepilot bundle export [path]` / `codepilot bundle import <path>`.
 * Returns the process exit code (0 on success).
 */
export async function runBundle(subcommandArgs: readonly string[], globals: ParsedArgs): Promise<number> {
  const core = await tryLoadCore();
  if (core === null) {
    process.stderr.write("codepilot-tui: bundle requires @codepilot/core (build packages/core first)\n");
    return 1;
  }
  const [action, ...rest] = subcommandArgs;
  switch (action) {
    case "export": {
      const target = resolve(rest[0] ?? "codepilot-bundle.json");
      try {
        const patch = globals.configPatch ? parseConfigPatch(globals.configPatch) : undefined;
        const bundle = await core.exportBundleToFile(target, {
          cwd: globals.cwd,
          profile: globals.profile,
          patch,
        });
        const counts =
          `${Object.keys(bundle.commands).length} commands, ` + `${Object.keys(bundle.agents).length} agents, ` + `${Object.keys(bundle.skills).length} skills`;
        process.stdout.write(`Exported bundle to ${target} (${counts})\n`);
        return 0;
      } catch (err) {
        process.stderr.write(`codepilot-tui: bundle export failed: ${(err as Error).message}\n`);
        return 1;
      }
    }
    case "import": {
      const source = rest[0];
      if (!source) {
        process.stderr.write("codepilot-tui: bundle import requires a path (codepilot bundle import <path>)\n");
        return 2;
      }
      try {
        const result = await core.importBundleFromFile(resolve(source));
        process.stdout.write(
          `Imported bundle: config -> ${result.configPath}, ` + `${result.commands} commands, ${result.agents} agents, ` + `${result.skills} skills\n`,
        );
        return 0;
      } catch (err) {
        process.stderr.write(`codepilot-tui: bundle import failed: ${(err as Error).message}\n`);
        return 1;
      }
    }
    default:
      process.stderr.write(`codepilot-tui: unknown bundle action "${action ?? ""}" (expected: export [path] | import <path>)\n`);
      return 2;
  }
}

/**
 * Try to dynamically import @codepilot/core. Returns null if the package
 * isn't built/linked (so we can fall back to the mock session during UI dev).
 */
async function tryLoadCore(): Promise<typeof import("@codepilot/core") | null> {
  try {
    // Dynamic import resolves through node_modules; the TUI's node_modules
    // contains the workspace link to packages/core/dist/index.js once built.
    const mod = await import("@codepilot/core");
    return mod;
  } catch {
    return null;
  }
}

/** Fixed port the shared daemon binds (and clients discover via serve.json). */
const SHARED_DAEMON_PORT = 18765;

/**
 * Resolve how to spawn the shared daemon from THIS runtime:
 * - Unified binary: re-exec ourselves (`<self> serve --daemon`); the command
 *   router dispatches `serve` to the protocol CLI.
 * - Source / npm (node + cli.js): run the protocol CLI entry directly so we do
 *   not depend on the TUI's own argv routing.
 */
function resolveDaemonLaunch(_cwd: string): {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  callerBuildTime?: number;
} {
  const base = ["serve", "--daemon", "--port", String(SHARED_DAEMON_PORT)];
  const env: NodeJS.ProcessEnv = { ...process.env, CODEPILOT_CLIENT: "tui" };
  const unified = (globalThis as { __CODEPILOT_UNIFIED__?: boolean }).__CODEPILOT_UNIFIED__ === true;
  const isBunCompiled = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
  if (unified && isBunCompiled) {
    // Self-execing the same unified binary: its embedded build time is ours.
    return { command: process.execPath, args: base, env, callerBuildTime: BUILD_TIME };
  }
  // Source/npm: resolve the protocol CLI entry and run it under node.
  try {
    const cliEntry = resolve(fileURLToPath(new URL("../../..", import.meta.url)), "packages", "protocol", "dist", "cli.js");
    if (existsSync(cliEntry)) return { command: process.execPath, args: [cliEntry, ...base], env };
  } catch {
    /* fall through */
  }
  // Last resort: re-exec the current entry (works when argv[1] is the cli).
  const entry = process.argv[1];
  return entry ? { command: process.execPath, args: [entry, ...base], env } : { command: process.execPath, args: base, env };
}

type TeardownRefs = {
  session?: { lifecycle: { dispose(): Promise<void> } };
  instance?: { unmount(): void };
  mouse?: { dispose(): void };
  caret?: { dispose(): void };
  restoreStderr?: () => void;
  localProtocol?: { close(): Promise<void> };
};

type SplashHandle = {
  unmount(): void;
  rerender(node: React.ReactElement): void;
};

function createShutdown(teardownRefs: TeardownRefs): {
  cleanup: (opts?: { silent?: boolean; exitCode?: number; reason?: string }) => Promise<void>;
  terminalDeath: (detail: string) => void;
} {
  let shuttingDown = false;
  const cleanup = async (opts?: { silent?: boolean; exitCode?: number; reason?: string }): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const silent = opts?.silent === true;
    if (!silent) {
      if (teardownRefs.mouse) process.stdout.write(MOUSE_OFF);
      teardownRefs.caret?.dispose();
      teardownRefs.mouse?.dispose();
      teardownRefs.instance?.unmount();
      teardownRefs.restoreStderr?.();
    }
    try {
      await teardownRefs.session?.lifecycle.dispose();
    } catch {
      /* ignore */
    }
    try {
      await teardownRefs.localProtocol?.close();
    } catch {
      /* ignore */
    }
    try {
      const { setTuiConfigRpc } = await import("./configRpc.js");
      const { setTuiEngineRpc } = await import("./engineRpc.js");
      setTuiConfigRpc(undefined);
      setTuiEngineRpc(undefined);
    } catch {
      /* ignore */
    }
    if (!silent) {
      // A graceful exit supersedes any speculative crash record the guards
      // wrote while keeping the process alive — it never actually crashed.
      try {
        clearExitReason();
      } catch {
        /* best-effort */
      }
    }
    process.exit(opts?.exitCode ?? 0);
  };
  const terminalDeath = (detail: string): void => {
    if (shuttingDown) return;
    try {
      writeExitReason({
        kind: "terminal-death",
        detail,
        at: new Date().toISOString(),
        code: 129,
      });
    } catch {
      /* best-effort */
    }
    // Hard cap: disposal of a live session can block on provider streams.
    setTimeout(() => process.exit(129), 5_000).unref();
    void cleanup({ silent: true, exitCode: 129, reason: detail });
  };
  return { cleanup, terminalDeath };
}

/**
 * Handle argv routes that must run before any UI/session startup. Returns
 * parsed args for the interactive path, or null when the process already
 * handled/terminated an early-exit route.
 */
async function routeStartup(rawArgv: string[]): Promise<ParsedArgs | null> {
  // Probe surface for daemon-binary freshness voting: print the embedded build
  // identity and exit before any routing / UI / update machinery starts. The
  // payload comes from the protocol build-info module bundled into this binary.
  if (rawArgv.includes("--build-info")) {
    process.stdout.write(`${buildInfoPayload()}\n`);
    process.exit(0);
  }
  // Run the code_mode child inside this binary when spawned as a subprocess.
  if (rawArgv[0] === "__code-mode-runner") {
    const { runCodeModeChild } = await import("@codepilot/core");
    await runCodeModeChild(rawArgv.slice(1));
    process.exit(0);
  }
  // Route protocol CLI commands (web / serve / run / …) to the protocol CLI so
  // a single binary serves both the interactive TUI and the command surface.
  if (rawArgv.length > 0 && CLI_COMMANDS.has(rawArgv[0]!)) {
    process.exit(await runProtocolCli(rawArgv));
  }

  const args = parseArgs(rawArgv);
  if (args.showHelp) {
    process.stdout.write(HELP);
    return null;
  }
  if (args.showVersion) {
    process.stdout.write(`codepilot ${VERSION}\n`);
    return null;
  }

  // Subcommands short-circuit before any session/UI setup.
  if (args.subcommand === "bundle") {
    process.exit(await runBundle(args.subcommandArgs, args));
  }

  // In-place update check (startup + daily). No-op outside ~/.codepilot installs.
  if (process.env.CODEPILOT_SKIP_UPDATE !== "1" && process.env.CODEPILOT_NO_UPDATE !== "1" && !process.argv.includes("--no-update")) {
    try {
      const { startSelfUpdateWatcher } = await import("@codepilot/core");
      startSelfUpdateWatcher();
    } catch {
      /* optional */
    }
  }

  if (!existsSync(args.cwd)) {
    process.stderr.write(`codepilot-tui: --cwd not found: ${args.cwd}\n`);
    process.exit(2);
  }
  return args;
}

/** `-p` / `--print` is the same one-shot path as `run`: no TUI session, no
 * approval bridge. Asks deny; exit codes come from stopReason. */
async function runPrintMode(args: ParsedArgs): Promise<void> {
  let prompt = args.prompt?.trim() ?? "";
  if (prompt === "") prompt = (await readStdin()).trim();
  if (prompt === "") {
    process.stderr.write("codepilot-tui: --print requires a prompt (pass positional args or pipe via stdin)\n");
    process.exit(2);
  }
  const flags: Record<string, string | boolean> = {
    cwd: args.cwd,
    "output-format": args.outputFormat ?? "text",
  };
  if (args.model) flags.model = args.model;
  if (args.provider) flags.provider = args.provider;
  if (args.yolo) flags.yolo = true;
  if (args.permissionMode) flags["permission-mode"] = args.permissionMode;
  if (args.resume) flags.resume = args.resume;
  if (args.allowedTools?.length) flags["allowed-tools"] = args.allowedTools.join(",");
  if (args.maxTurns) flags["max-turns"] = String(args.maxTurns);
  if (args.outputSchema) flags["output-schema"] = args.outputSchema;
  process.exit(await cmdRun([prompt], flags));
}

/** Register signal/pipe handlers and gate an untrusted project before startup. */
async function setupTerminalSession(args: ParsedArgs, cleanup: () => Promise<void>, terminalDeath: (detail: string) => void): Promise<string | undefined> {
  // Ask before the first session in an untrusted folder: creating one loads
  // the folder's project config, hooks and MCP servers.
  // Signal handlers register BEFORE any blocking prompt (trust, onboarding):
  // the whole startup window is exposed to terminal death, and a session can
  // only be lost once it exists — but the exit-reason record matters always.
  // Mutable refs are filled in as startup progresses; cleanup reads whatever
  // is live at fire time.
  // Consumed inside the interactive gate the moment handlers are live — the
  // record must not depend on daemon negotiation completing.
  let exitNotice: string | undefined;
  if (!args.print && !args.mock && process.stdin.isTTY && process.stdout.isTTY) {
    process.on("SIGINT", () => void cleanup());
    process.on("SIGTERM", () => void cleanup());
    // POSIX terminal death: the hangup signal itself.
    process.on("SIGHUP", () => terminalDeath(t("SIGHUP received")));
    // Windows / no-SIGHUP terminal death: the output pipe breaks instead. Once
    // the pipe is dead, ink's next paint would throw uncaught — take the silent
    // path first. EPIPE here is unambiguous: nothing else writes to stdout.
    process.stdout.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "EPIPE" || (err as NodeJS.ErrnoException).code === "EIO") {
        terminalDeath(`write ${(err as NodeJS.ErrnoException).code} on stdout`);
      }
    });
    try {
      const last = consumeExitReason();
      if (last && last.kind !== "clean") {
        const when = last.at ? ` at ${last.at.slice(0, 19).replace("T", " ")}` : "";
        exitNotice = `Previous exit${when}: ${last.detail} — the session was saved; resume with /resume.`;
      }
    } catch {
      /* surfacing is best-effort */
    }

    if (!(await confirmProjectTrust(args.cwd))) process.exit(1);
  }
  return exitNotice;
}

async function attachSharedDaemon(
  args: ParsedArgs,
  splash: SplashHandle | undefined,
  bridge: ReturnType<typeof createPermissionBridge>,
  questionBridge: ReturnType<typeof createQuestionBridge>,
  initialAgentMode: import("@codepilot/core").AgentMode,
  initialModel: string | undefined,
): Promise<{
  session: import("@codepilot/core").SessionPublic;
  remote: import("./remoteSession.js").RemoteSession;
  connection: import("./ui/App.js").ConnectionInfo;
  agentMode: import("@codepilot/core").AgentMode;
  model: string | undefined;
} | null> {
  // Attach to the shared `serve` daemon so every client (desktop, web, IDE,
  // terminal) drives ONE local server. If none is running, the terminal spawns
  // the shared daemon itself and then connects — so whoever starts first owns
  // the server and the rest attach to it.
  splash?.rerender(
    React.createElement(Spinner, {
      label: "Connecting to the CodePilot daemon…",
    }),
  );
  let agentMode = initialAgentMode;
  let model = initialModel;
  try {
    const { discoverOrSpawnDaemon } = await import("@codepilot/protocol");
    const launch = resolveDaemonLaunch(args.cwd);
    const { info } = await discoverOrSpawnDaemon({
      command: launch.command,
      args: launch.args,
      cwd: args.cwd,
      env: launch.env,
      ...(launch.callerBuildTime !== undefined ? { callerBuildTime: launch.callerBuildTime } : {}),
    });
    if (info) {
      const { RemoteSession } = await import("./remoteSession.js");
      const remote = await RemoteSession.connect({
        url: info.url,
        token: info.token || undefined,
        cwd: args.cwd,
        sessionId: args.resume,
        attachNewest: args.attach,
        agentMode,
        onPermissionRequest: (req) => bridge.waitDecision(req),
        onAskUser: (req) => questionBridge.waitAnswers(req),
        onPromptResolved: (kind, requestId) => (kind === "permission" ? bridge.dismiss(requestId) : questionBridge.dismiss(requestId)),
        rediscover: async () => {
          const { readLiveServeInfo, discoverOrSpawnDaemon } = await import("@codepilot/protocol");
          const live = await readLiveServeInfo();
          if (live) return { url: live.url, token: live.token || undefined };
          const relaunch = resolveDaemonLaunch(args.cwd);
          const again = await discoverOrSpawnDaemon({
            command: relaunch.command,
            args: relaunch.args,
            cwd: args.cwd,
            env: relaunch.env,
            ...(relaunch.callerBuildTime !== undefined ? { callerBuildTime: relaunch.callerBuildTime } : {}),
          });
          return again.info ? { url: again.info.url, token: again.info.token || undefined } : null;
        },
      });
      const { configRpcFromWire, setTuiConfigRpc } = await import("./configRpc.js");
      const { engineRpcFromWire, setTuiEngineRpc } = await import("./engineRpc.js");
      setTuiConfigRpc(configRpcFromWire(remote.configWire(), args.cwd));
      setTuiEngineRpc(engineRpcFromWire(remote.configWire(), args.cwd));
      agentMode = remote.modes.getAgentMode();
      model = remote.models.getModel() || model;
      return {
        session: remote as unknown as import("@codepilot/core").SessionPublic,
        remote,
        connection: {
          mode: args.resume ? "following" : args.attach ? "following" : "shared",
          sessionId: remote.id,
        },
        agentMode,
        model,
      };
    }
  } catch {
    // The shared serve was unreachable; fall through to a local in-process
    // engine. The welcome header reflects the local mode instead.
  }
  return null;
}

async function connectLocalEngine(
  args: ParsedArgs,
  bridge: ReturnType<typeof createPermissionBridge>,
  questionBridge: ReturnType<typeof createQuestionBridge>,
  teardownRefs: TeardownRefs,
  initialAgentMode: import("@codepilot/core").AgentMode,
  initialModel: string | undefined,
): Promise<{
  session: import("@codepilot/core").SessionPublic;
  remote: import("./remoteSession.js").RemoteSession;
  agentMode: import("@codepilot/core").AgentMode;
  model: string | undefined;
}> {
  let patch: Record<string, unknown> | undefined;
  if (args.configPatch !== undefined) {
    try {
      patch = parseConfigPatch(args.configPatch);
    } catch (err) {
      process.stderr.write(`codepilot-tui: ${(err as Error).message}\n`);
      process.exit(2);
    }
  }
  const permissionMode: import("@codepilot/core").PermissionMode = args.yolo ? "yolo" : "ask";
  const { startLocalProtocol } = await import("./localProtocol.js");
  const { RemoteSession } = await import("./remoteSession.js");
  const { configRpcFromWire, setTuiConfigRpc } = await import("./configRpc.js");
  const { engineRpcFromWire, setTuiEngineRpc } = await import("./engineRpc.js");
  const local = await startLocalProtocol({
    cwd: args.cwd,
    permissionMode,
    configProfile: args.profile,
    configPatch: patch,
  });
  teardownRefs.localProtocol = local;
  const remote = await RemoteSession.connect({
    url: "loopback://local",
    cwd: args.cwd,
    sessionId: args.resume,
    agentMode: initialAgentMode,
    model: args.model,
    permissionMode,
    openTransport: local.openClient,
    onPermissionRequest: (req) => bridge.waitDecision(req),
    onAskUser: (req) => questionBridge.waitAnswers(req),
    onPromptResolved: (kind, requestId) => (kind === "permission" ? bridge.dismiss(requestId) : questionBridge.dismiss(requestId)),
  });
  setTuiConfigRpc(configRpcFromWire(remote.configWire(), args.cwd));
  setTuiEngineRpc(engineRpcFromWire(remote.configWire(), args.cwd));
  return {
    session: remote as unknown as import("@codepilot/core").SessionPublic,
    remote,
    agentMode: remote.modes.getAgentMode(),
    model: remote.models.getModel() || initialModel,
  };
}

function buildController(
  args: ParsedArgs,
  core: typeof import("@codepilot/core") | null,
  currentRemote: import("./remoteSession.js").RemoteSession | null,
): import("./ui/controller.js").SessionController {
  // We need a way for the UI to (a) trigger runGoal and (b) list sessions,
  // and to (c) override the model/mode at runtime via slash commands. The
  // simplest approach: expose a tiny mutable "controller" object that the
  // TUI can call into. For the mock case we wire it to no-ops or in-memory
  // equivalents.
  const remoteForController = currentRemote as import("./remoteSession.js").RemoteSession | null;
  return remoteForController
    ? (() => {
        let remote = remoteForController;
        return {
          kind: "remote" as const,
          cwd: args.cwd,
          listSessions: () => remote.listSessions(),
          openSession: async (id: string) => {
            remote = await remote.reopen(id);
            return remote as unknown as import("@codepilot/core").Session;
          },
          renameSession: (id: string, name: string) => remote.renameSession(id, name),
          deleteSession: (id: string) => remote.deleteSession(id),
          setSessionPinned: (id: string, pinned: boolean) => remote.setSessionPinned(id, pinned),
          setSessionArchived: (id: string, archived: boolean) => remote.setSessionArchived(id, archived),
        };
      })()
    : core === null
      ? {
          kind: "mock",
          listSessions: async () => [],
          runGoal: async () => ({ status: "blocked", reason: "mock mode" }),
        }
      : {
          kind: "core",
          core,
          cwd: args.cwd,
          resumeId: args.resume,
        };
}

async function runLinearSession(
  args: ParsedArgs,
  session: import("@codepilot/core").SessionPublic,
  bridge: ReturnType<typeof createPermissionBridge>,
  questionBridge: ReturnType<typeof createQuestionBridge>,
  teardownRefs: TeardownRefs,
  restoreStderr: () => void,
): Promise<void> {
  const { runLinearApp } = await import("./linearApp.js");
  await runLinearApp({
    session: {
      subscribe: (listener) => session.subscribe(listener as never),
      turns: session.turns ?? {
        prompt: (text: string) => (session as unknown as { prompt(t: string): Promise<unknown> }).prompt(text),
      },
    },
    permissionBridge: bridge,
    questionBridge,
    initialPrompt: args.prompt,
  });
  restoreStderr();
  try {
    await session.lifecycle.dispose();
  } catch {
    /* ignore */
  }
  try {
    await teardownRefs.localProtocol?.close();
  } catch {
    /* ignore */
  }
}

async function main(): Promise<void> {
  const { initTuiLocale } = await import("./i18n.js");
  initTuiLocale();
  const rawArgv = process.argv.slice(2);
  const args = await routeStartup(rawArgv);
  if (args === null) return;

  if (args.print) {
    await runPrintMode(args);
    return;
  }

  const teardownRefs: TeardownRefs = {};
  const { cleanup, terminalDeath } = createShutdown(teardownRefs);
  const exitNotice = await setupTerminalSession(args, cleanup, terminalDeath);

  // Immediate boot feedback: daemon discovery + spawn +
  // connect can take 10s+ cold — render a spinner frame NOW so the terminal
  // never sits blank. `rerender` updates the phase label in place; the frame
  // unmounts right before the real App mounts. Skipped for --print: headless
  // output must stay pipe-clean.
  let splash: SplashHandle | undefined;
  const { screenReaderRequested } = await import("./linearApp.js");
  const linear = screenReaderRequested(args.screenReader);
  if (!args.print && !linear && process.stdout.isTTY) {
    splash = render(React.createElement(Spinner, { label: "Starting CodePilot…" }));
  }

  // Build a core session. In mock mode (or when core isn't installed yet),
  // fall back to an in-memory mock so the UI is still exercisable.
  let session!: import("@codepilot/core").SessionPublic;
  let core: typeof import("@codepilot/core") | null = null;
  let permissionMode: import("@codepilot/core").PermissionMode = args.yolo ? "yolo" : "ask";
  let agentMode: import("@codepilot/core").AgentMode = args.mode ?? "agent";
  let model: string | undefined = args.model;
  const bridge = createPermissionBridge();
  const questionBridge = createQuestionBridge();
  const goalBridge = createGoalBridge();

  let attached = false;
  // How the UI reached its engine, for the welcome header. Left undefined for
  // mock/print; set to "local" when the shared daemon was unreachable or
  // `--local` forced a standalone engine.
  let connection: import("./ui/App.js").ConnectionInfo | undefined;
  let currentRemote: import("./remoteSession.js").RemoteSession | null = null;
  // `--local` forces a standalone in-process engine; --mock and --print want a
  // self-contained one-shot run.
  if (!args.mock && !args.local && !args.print) {
    const shared = await attachSharedDaemon(args, splash, bridge, questionBridge, agentMode, model);
    if (shared) {
      session = shared.session;
      currentRemote = shared.remote;
      agentMode = shared.agentMode;
      model = shared.model;
      attached = true;
      connection = shared.connection;
    }
  }

  if (!args.mock && !attached) {
    core = await tryLoadCore();
    // Not on the shared daemon — a standalone in-process engine drives this UI.
    if (!args.print) connection = { mode: "local" };
  }

  if (attached) {
    // `session` is already the RemoteSession — nothing to build locally.
  } else if (core === null) {
    // Dev fallback — never blocks UI work while core is being implemented.
    const mock = createMockSession({
      cwd: args.cwd,
      yolo: args.yolo,
      bridge,
      questionBridge,
      initialAgentMode: agentMode,
    });
    session = mock.session;
    permissionMode = args.yolo ? "yolo" : "ask";
    model = model ?? mock.defaultModel;
  } else {
    const local = await connectLocalEngine(args, bridge, questionBridge, teardownRefs, agentMode, model);
    session = local.session;
    currentRemote = local.remote;
    attached = true;
    agentMode = local.agentMode;
    model = local.model;
  }

  const controller = buildController(args, core, currentRemote);

  const restoreStderr = installStderrCapture();
  teardownRefs.restoreStderr = restoreStderr;
  // Mouse reports are consumed before Ink sees them (`stdin` is our filtered
  // stream); the App subscribes to the parsed events for click hit-testing.
  // Stdin proxy chain, outermost first: bracketed paste is reassembled into
  // single events before any consumer parses bytes (paste newlines must never
  // surface as lone submit keystrokes), then mouse reports are filtered out.
  const pasteIn = process.stdin.isTTY ? pasteReassemblingStdin(process.stdin) : undefined;
  const mouse = pasteIn ? createMouseStdin(pasteIn) : undefined;
  if (mouse) teardownRefs.mouse = mouse;
  // The prompt declares its caret cell; this stream parks the terminal cursor
  // there after each frame so IME preedit is drawn inside the input, not at the
  // bottom-left of the screen.
  const frameOut = process.stdout.isTTY ? wrapSynchronizedStdout(process.stdout) : process.stdout;
  const caret = process.stdout.isTTY ? createCaretStdout(frameOut) : undefined;
  if (caret) teardownRefs.caret = caret;
  teardownRefs.session = session;
  splash?.unmount();
  splash = undefined;
  if (linear) {
    await runLinearSession(args, session, bridge, questionBridge, teardownRefs, restoreStderr);
    return;
  }
  const instance = render(
    React.createElement(AppUI, {
      session,
      controller,
      permissionBridge: bridge,
      questionBridge,
      goalBridge,
      cwd: args.cwd,
      model,
      permissionMode,
      initialAgentMode: agentMode,
      initialPrompt: args.prompt,
      connection,
      initialNotice: exitNotice,
    }),
    {
      ...(mouse ? { stdin: mouse.stdin } : {}),
      ...(caret ? { stdout: caret.stdout } : {}),
    },
  );
  if (mouse) process.stdout.write(MOUSE_ON);
  teardownRefs.instance = instance;

  await instance.waitUntilExit();
  caret?.dispose();
  if (mouse) {
    process.stdout.write(MOUSE_OFF);
    mouse.dispose();
  }
  restoreStderr();
  try {
    await session.lifecycle.dispose();
  } catch {
    /* ignore */
  }
  try {
    await teardownRefs.localProtocol?.close();
  } catch {
    /* ignore */
  }
}

/** Ask about a project that carries files needing trust, before any of them
 * could load. Resolves false when the user wants to leave. */
async function confirmProjectTrust(cwd: string): Promise<boolean> {
  const core = await tryLoadCore();
  if (core === null || !core.projectTrust(cwd).undecided) return true;
  const answer = await new Promise<TrustAnswer>((done) => {
    const ui = render(
      React.createElement(TrustPrompt, {
        cwd,
        broad: core.isBroadFolder(cwd),
        onDecide: (choice: TrustAnswer) => {
          ui.clear();
          ui.unmount();
          done(choice);
        },
      }),
      { exitOnCtrlC: false },
    );
  });
  if (answer === "exit") return false;
  core.setProjectTrust(cwd, answer === "trust");
  return true;
}

// Run. Top-level await keeps the entry simple and lets async errors surface.
const __filename = fileURLToPath(import.meta.url);
const __entry = process.argv[1] !== undefined ? resolve(process.argv[1]) : resolve(__filename);
if (__entry === __filename) {
  main().catch((err: unknown) => {
    const debug = process.env.CODEPILOT_LOG_LEVEL === "debug";
    const msg = err instanceof Error ? (debug ? (err.stack ?? err.message) : err.message) : String(err);
    process.stderr.write(`codepilot-tui: ${msg}\n`);
    if (err instanceof Error && !debug) {
      process.stderr.write(`${t("(set CODEPILOT_LOG_LEVEL=debug for details)")}\n`);
    }
    process.exit(1);
  });
}

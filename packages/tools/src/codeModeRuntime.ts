// code_mode execution runtimes: in-process QuickJS-WASM (opt-in) and the
// default subprocess runtime, plus the child entry and its wire protocol.

import { type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ToolContext } from "@codepilot/kernel/types.js";
import { jobObjectLauncherPath, resolveSandbox, refreshGitProtectedSubpaths, wrapCommand, modelShellEnv } from "@codepilot/sandbox/sandbox.js";
import { spawnShellCommand } from "./bashProcess.js";
import { CODE_MODE_API_METHODS, runInQuickJS } from "./codeModeQuickjs.js";

/** Curated helpers + optional deferred `tools` namespace. Helpers and
 * `tools.call` share the permissioned leaf path when the agent loop wires
 * `callDeferredTool`. */
export type CodeModeApi = {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<string>;
  editFile(path: string, oldStr: string, newStr: string): Promise<string>;
  bash(command: string, bashTimeout?: number): Promise<string>;
  grep(pattern: string, path?: string): Promise<string>;
  glob(pattern: string): Promise<string>;
  ls(path?: string): Promise<string>;
  readArtifact(ref: string, startLine?: number, maxLines?: number): Promise<string>;
  tools?:
    | {
        search(query?: string | { query?: string | undefined }): Promise<string>;
        describe(name: string | { name: string }): Promise<string>;
        call(name: string | { name: string }, args?: Record<string, unknown>): Promise<string>;
      }
    | undefined;
  /** Spawn a one-shot subagent from inside a script: full permissioned child
   * run, resolved when it finishes. Structured returns travel as parsed JSON
   * when `schema` is given. Absent when the session wires no runner — the
   * global simply does not exist in the sandbox then. */
  agent?: ((prompt: string, options?: Record<string, unknown>) => Promise<unknown>) | undefined;
  /** One bare model call — no tools, no history. Cheap composition glue for
   * scripts that need a judgment or a rewrite mid-flow. */
  llm?: ((prompt: string, options?: Record<string, unknown>) => Promise<unknown>) | undefined;
  /** Multi-turn worker factory — id-based so both runtimes share one shape;
   * the ergonomic object form is rebuilt sandbox-side. */
  agents?: {
    start(options: Record<string, unknown> | undefined): Promise<string>;
    ask(id: string, prompt: string, options?: Record<string, unknown>): Promise<unknown>;
    close(id: string): Promise<void>;
  };
  /** Raw HTTP for API composition — parent-executed, permissioned per host
   * through the network tier. Returns the plain response envelope; ergonomic
   * accessors are rebuilt sandbox-side. */
  fetch?: ((url: string, init?: Record<string, unknown>) => Promise<unknown>) | undefined;
  /** Internal: abort all live workers. Not exposed to the sandbox — the
   * exposure lists below enumerate exactly what scripts may see. */
  closeWorkers?: (() => Promise<void>) | undefined;
};

/** Curated helper names — IPC + guest globals. */
const API_METHODS = CODE_MODE_API_METHODS;

/** The common outcome of either runtime: the final expression value (or
 * undefined), captured console output, and an error message if the code threw
 * or the runtime failed. */
export interface RunOutcome {
  result: unknown;
  stdoutLines: string[];
  stderrLines: string[];
  error?: string | undefined;
  /** Present only on a successful run: the script's store mutations, applied
   * to the backing store by the caller. Failed runs report nothing, so a
   * script that throws never persists half of its writes. */
  storeWrites?: { set: Record<string, unknown>; delete: string[] } | undefined;
  /** Internal signal: the subprocess wrap refused to launch because the OS
   * sandbox backend could not enforce its grants. The caller may fall back to
   * the in-process WASM runtime instead of running host code bare. */
  sandboxDenied?: boolean | undefined;
}

const CODE_MODE_RUNNER_SUBCOMMAND = "__code-mode-runner";

// ---------------------------------------------------------------------------
// Runtime: in-process QuickJS-WASM (opt-in)
// ---------------------------------------------------------------------------

export async function runInVm(
  code: string,
  timeout: number,
  api: CodeModeApi,
  signal: AbortSignal | undefined,
  storeSnapshot: Record<string, unknown>,
  maxToolCalls?: number,
): Promise<RunOutcome> {
  return runInQuickJS(code, timeout, {
    api,
    storeSnapshot,
    maxToolCalls,
    signal,
  });
}

// ---------------------------------------------------------------------------
// Runtime: subprocess (default, OS-sandboxed)
// ---------------------------------------------------------------------------

// The child evaluates user code in QuickJS and talks to the parent over a
// line-delimited JSON protocol on stdio:
//   child → parent (stdout):
//     {"t":"call","id":N,"fn":"readFile","args":[...]}  request a tool call
//     {"t":"log","stream":"out"|"err","text":"..."}      console output
//     {"t":"done","ok":true,"result":<json>}             final value
//     {"t":"done","ok":false,"error":"..."}              threw
//   parent → child (stdin):
//     {"t":"reply","id":N,"ok":true,"value":<json>}      tool call result
//     {"t":"reply","id":N,"ok":false,"error":"..."}      tool call failed

function runtimeModuleHref(): string {
  const here = fileURLToPath(import.meta.url);
  const dist = here.endsWith(".ts") ? join(dirname(here), "..", "dist", "codeModeRuntime.js") : here;
  if (!existsSync(dist)) {
    throw new Error("code_mode subprocess requires a built @codepilot/tools runtime");
  }
  return pathToFileURL(dist).href;
}

/** Child entry used by the Node bootstrap and the compiled-binary subcommand. */
export async function runCodeModeChild(argv: string[]): Promise<void> {
  const fs = await import("node:fs");
  const [codePath, storePath, hasTools, hasAgent, hasLlm, hasAgents, hasFetch, timeoutRaw] = argv;
  if (!codePath) process.exit(2);
  const timeout = Number(timeoutRaw);
  const userCode = fs.readFileSync(codePath, "utf-8");
  let storeSnapshot: Record<string, unknown> = {};
  if (storePath && storePath !== "-") {
    try {
      const parsed = JSON.parse(fs.readFileSync(storePath, "utf-8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        storeSnapshot = parsed as Record<string, unknown>;
      }
    } catch {
      /* missing or corrupt snapshot reads as empty */
    }
  }

  let seq = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const send = (obj: unknown): void => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  const callParent = (fn: string, args: unknown[]): Promise<unknown> => {
    const id = ++seq;
    const packed = [...args];
    while (packed.length > 0 && packed[packed.length - 1] === undefined) packed.pop();
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      send({ t: "call", id, fn, args: packed });
    });
  };

  let finished = false;
  // The parent may die while this child is blocked awaiting an IPC reply;
  // exit on pipe EOF so an orphaned runner never outlives the turn (and
  // never keeps its workspace cwd locked on Windows).
  process.stdin.on("end", () => {
    if (!finished) process.exit(0);
  });

  let buf = "";
  process.stdin.setEncoding("utf-8");
  process.stdin.on("data", (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg: {
        t?: string | undefined;
        id?: number | undefined;
        ok?: boolean | undefined;
        value?: unknown | undefined;
        error?: string | undefined;
      };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        continue;
      }
      if (msg.t === "reply" && typeof msg.id === "number") {
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        if (msg.ok) p.resolve(msg.value);
        else p.reject(new Error(msg.error || "tool call failed"));
      }
    }
  });

  const api: CodeModeApi = {
    readFile: (path) => callParent("readFile", [path]) as Promise<string>,
    writeFile: (path, content) => callParent("writeFile", [path, content]) as Promise<string>,
    editFile: (path, oldStr, newStr) => callParent("editFile", [path, oldStr, newStr]) as Promise<string>,
    bash: (command, bashTimeout) => callParent("bash", [command, bashTimeout]) as Promise<string>,
    grep: (pattern, path) => callParent("grep", [pattern, path]) as Promise<string>,
    glob: (pattern) => callParent("glob", [pattern]) as Promise<string>,
    ls: (path) => callParent("ls", [path]) as Promise<string>,
    readArtifact: (ref, startLine, maxLines) => callParent("readArtifact", [ref, startLine, maxLines]) as Promise<string>,
  };
  if (hasTools === "1") {
    api.tools = {
      search: (query) => callParent("tools_search", [query]) as Promise<string>,
      describe: (name) => callParent("tools_describe", [name]) as Promise<string>,
      call: (name, args) => callParent("tools_call", [name, args]) as Promise<string>,
    };
  }
  if (hasAgent === "1") api.agent = (prompt, options) => callParent("agent", [prompt, options]);
  if (hasLlm === "1") api.llm = (prompt, options) => callParent("llm", [prompt, options]);
  if (hasFetch === "1") api.fetch = (url, init) => callParent("fetch", [url, init]);
  if (hasAgents === "1") {
    api.agents = {
      start: (options) => callParent("agents_start", [options]) as Promise<string>,
      ask: (id, prompt, options) => callParent("agents_ask", [id, prompt, options]),
      close: async (id) => {
        await callParent("agents_close", [id]);
      },
    };
  }

  const outcome = await runInQuickJS(userCode, Number.isFinite(timeout) && timeout > 0 ? timeout : 30_000, {
    api,
    storeSnapshot,
  });
  finished = true;
  for (const line of outcome.stdoutLines) send({ t: "log", stream: "out", text: line });
  for (const line of outcome.stderrLines) send({ t: "log", stream: "err", text: line });
  if (outcome.error !== undefined) {
    send({ t: "done", ok: false, error: outcome.error });
  } else {
    let json: unknown;
    try {
      json = outcome.result === undefined ? undefined : JSON.parse(JSON.stringify(outcome.result));
    } catch {
      json = String(outcome.result);
    }
    send({
      t: "done",
      ok: true,
      result: json,
      storeWrites: outcome.storeWrites,
    });
  }
  // Flush stdout before exiting: process.exit() can drop buffered pipe writes
  // (notably on Node 20 under heavy output), losing the `done` frame and making
  // the parent treat a finished run as a crashed child. The trailing newline
  // is an ignored blank protocol line; its callback fires after prior frames
  // have drained to the OS.
  process.stdout.write("\n", () => process.exit(outcome.error !== undefined ? 1 : 0));
}

type SubprocessState = {
  stdoutLines: string[];
  stderrLines: string[];
  result: unknown;
  error: string | undefined;
  sandboxDenied?: boolean | undefined;
  storeWrites: RunOutcome["storeWrites"];
  toolCallCount: number;
};

async function invokeSubprocessApi(fn: string, args: unknown[], api: CodeModeApi): Promise<unknown> {
  if ((API_METHODS as ReadonlyArray<string>).includes(fn)) {
    return (api[fn as keyof CodeModeApi] as (...a: unknown[]) => Promise<unknown>)(...args);
  }
  if (fn === "tools_search" && api.tools) {
    // Pass the raw argument through — the guest API accepts both a
    // bare string and the { query } / { name } object form, and
    // reports anything else as a clear error.
    return api.tools.search(args[0] as string | { query?: string | undefined } | undefined);
  }
  if (fn === "tools_describe" && api.tools) {
    return api.tools.describe(args[0] as string | { name: string });
  }
  if (fn === "tools_call" && api.tools) {
    return api.tools.call(args[0] as string | { name: string }, args[1] as Record<string, unknown> | undefined);
  }
  if (fn === "agent" && api.agent) {
    return api.agent(args[0] as string, args[1] as Record<string, unknown> | undefined);
  }
  if (fn === "llm" && api.llm) {
    return api.llm(args[0] as string, args[1] as Record<string, unknown> | undefined);
  }
  if (fn === "agents_start" && api.agents) {
    return api.agents.start(args[0] as Record<string, unknown> | undefined);
  }
  if (fn === "agents_ask" && api.agents) {
    return api.agents.ask(args[0] as string, args[1] as string, args[2] as Record<string, unknown> | undefined);
  }
  if (fn === "agents_close" && api.agents) {
    return api.agents.close(args[0] as string);
  }
  if (fn === "fetch" && api.fetch) {
    return api.fetch(args[0] as string, args[1] as Record<string, unknown> | undefined);
  }
  throw new Error(`unknown API ${fn}`);
}

async function handleSubprocessMessage(
  msg: Record<string, unknown>,
  state: SubprocessState,
  api: CodeModeApi,
  maxToolCalls: number | undefined,
  reply: (obj: unknown) => void,
  onDone: () => void,
): Promise<void> {
  if (msg.t === "log") {
    const text = String(msg.text ?? "");
    if (msg.stream === "err") state.stderrLines.push(text);
    else state.stdoutLines.push(text);
    return;
  }
  if (msg.t === "call") {
    const id = msg.id;
    const fn = String(msg.fn);
    const args = Array.isArray(msg.args) ? msg.args : [];
    state.toolCallCount += 1;
    if (maxToolCalls !== undefined && state.toolCallCount > maxToolCalls) {
      // Every later call rejects the same way, so a script that catches
      // this still cannot make progress — it must finish or throw.
      reply({
        t: "reply",
        id,
        ok: false,
        error: `Execution exceeded its tool-call limit of ${maxToolCalls}.`,
      });
      return;
    }
    try {
      const value = await invokeSubprocessApi(fn, args, api);
      reply({ t: "reply", id, ok: true, value });
    } catch (err) {
      reply({
        t: "reply",
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }
  if (msg.t === "done") {
    if (msg.ok) {
      state.result = msg.result;
      const sw = msg.storeWrites as { set?: unknown | undefined; delete?: unknown | undefined } | undefined;
      if (sw && typeof sw === "object" && sw.set && typeof sw.set === "object" && Array.isArray(sw.delete)) {
        state.storeWrites = {
          set: sw.set as Record<string, unknown>,
          delete: sw.delete as string[],
        };
      }
    } else {
      state.error = String(msg.error ?? "code_mode subprocess failed");
    }
    onDone();
  }
}

type SubprocessProcessParams = {
  hostRunner: { shell: string; shellArgs: string[]; command: string };
  ctx: ToolContext;
  electronAsNode: boolean;
  timeout: number;
  api: CodeModeApi;
  maxToolCalls: number | undefined;
  state: SubprocessState;
};

async function runSubprocessProcess(params: SubprocessProcessParams): Promise<void> {
  const { ctx, state } = params;
  await new Promise<void>((resolve) => {
    const child = spawnShellCommand(params.hostRunner.command, params.hostRunner.shell, params.hostRunner.shellArgs, {
      cwd: ctx.cwd,
      env: params.electronAsNode
        ? {
            ...modelShellEnv(process.env, ctx.config?.shellEnv),
            ELECTRON_RUN_AS_NODE: "1",
          }
        : modelShellEnv(process.env, ctx.config?.shellEnv),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // Windows `detached` drops wsl.exe's pipes. Process-group kill is Unix-only.
      detached: process.platform !== "win32",
    }) as ChildProcessWithoutNullStreams;
    let settled = false;
    let outBuf = "";
    let errBuf = "";
    let done = false;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ctx.signal) ctx.signal.removeEventListener("abort", onAbort);
      try {
        child.stdin.end();
      } catch {
        /* already closed */
      }
      resolve();
    };

    const reply = (obj: unknown): void => {
      try {
        child.stdin.write(`${JSON.stringify(obj)}\n`);
      } catch {
        /* child gone */
      }
    };

    const handleMessage = (msg: Record<string, unknown>): Promise<void> =>
      handleSubprocessMessage(msg, state, params.api, params.maxToolCalls, reply, () => {
        done = true;
        // End the child's stdin so it can exit, but wait for `close` before
        // resolving: the caller removes a workspace that is the child's cwd,
        // which fails on Windows until the process has actually exited.
        try {
          child.stdin.end();
        } catch {
          /* already closed */
        }
      });

    const drain = (chunk: string): void => {
      outBuf += chunk;
      let nl: number;
      while ((nl = outBuf.indexOf("\n")) >= 0) {
        const line = outBuf.slice(0, nl);
        outBuf = outBuf.slice(nl + 1);
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line);
        } catch {
          // Non-protocol stdout (e.g. a native warning) — surface as output.
          state.stdoutLines.push(line);
          continue;
        }
        void handleMessage(msg);
      }
    };

    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", drain);
    child.stderr.setEncoding("utf-8");
    child.stderr.on("data", (chunk: string) => {
      errBuf += chunk;
    });

    child.on("error", (err) => {
      if (!done) state.error = err instanceof Error ? err.message : String(err);
      finish();
    });
    child.on("close", () => {
      // If the child exited without a `done` frame, surface any stderr as the
      // error (e.g. the sandbox refused to launch the runner).
      if (!done && state.error === undefined) {
        state.error = errBuf.trim() || "code_mode subprocess exited without a result";
      } else if (errBuf.trim()) {
        for (const l of errBuf.trimEnd().split("\n")) state.stderrLines.push(l);
      }
      finish();
    });

    const terminate = (): void => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
    };
    const onAbort = (): void => {
      if (!done) state.error = "aborted";
      terminate();
    };
    const timer = setTimeout(() => {
      if (!done) state.error = `code_mode timed out after ${params.timeout}ms`;
      terminate();
    }, params.timeout);
    if (ctx.signal) {
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener("abort", onAbort);
    }
  });
}

export async function runInSubprocess(
  code: string,
  timeout: number,
  api: CodeModeApi,
  ctx: ToolContext,
  storeSnapshot: Record<string, unknown>,
  maxToolCalls?: number,
): Promise<RunOutcome> {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");

  const state: SubprocessState = {
    stdoutLines: [],
    stderrLines: [],
    result: undefined,
    error: undefined,
    storeWrites: undefined,
    toolCallCount: 0,
  };

  const policy = refreshGitProtectedSubpaths(ctx.sandbox ?? resolveSandbox(undefined, ctx.cwd));
  // Private tmp bind-mounts over /tmp inside the jail, so a runner staged in
  // the host temp directory is invisible to the child (MODULE_NOT_FOUND).
  // The session scratch dir and the policy scratch root are bind-mounted at
  // their real paths and stay readable.
  const base = ctx.scratchDir ?? (policy.tmpWrite === "private" ? policy.scratchDir : os.tmpdir());
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, "codemode-"));
  const runnerPath = path.join(dir, "runner.mjs");
  const codePath = path.join(dir, "user.js");
  const storeSnapshotPath = path.join(dir, "store.json");
  const moduleHref = runtimeModuleHref();
  await fs.writeFile(
    runnerPath,
    `import { pathToFileURL } from "node:url";\nconst href = process.argv[2];\nconst mod = await import(href);\nawait mod.runCodeModeChild(process.argv.slice(3));\n`,
    "utf-8",
  );
  await fs.writeFile(codePath, code, "utf-8");
  await fs.writeFile(storeSnapshotPath, JSON.stringify(storeSnapshot), "utf-8");

  const nodeBin = process.execPath;
  const hasTools = api.tools ? "1" : "0";
  const hasAgent = api.agent ? "1" : "0";
  const hasLlm = api.llm ? "1" : "0";
  const hasAgents = api.agents ? "1" : "0";
  const hasFetch = api.fetch ? "1" : "0";
  const execBase = path.basename(nodeBin).toLowerCase();
  // Compiled binaries point process.execPath at the app itself, so dispatch via the hidden runner subcommand.
  // Electron-as-node (the desktop-hosted daemon) is NOT such a binary: the hidden
  // subcommand exists only in the compiled CLI's argument dispatch, while this
  // process executes JavaScript directly once ELECTRON_RUN_AS_NODE rides along
  // in the inherited environment — so it takes the plain-runtime path.
  const electronAsNode = typeof (process.versions as { electron?: string | undefined }).electron === "string";
  const isJsRuntime = execBase === "node" || execBase === "node.exe" || execBase === "bun" || execBase === "bun.exe" || electronAsNode;
  const isWin = process.platform === "win32";
  const quote = isWin ? windowsQuoteArg : shellQuoteArg;
  const childArgs = `${quote(codePath)} ${quote(storeSnapshotPath)} ${hasTools} ${hasAgent} ${hasLlm} ${hasAgents} ${hasFetch} ${timeout}`;
  const inner = isJsRuntime
    ? `${quote(nodeBin)} ${quote(runnerPath)} ${quote(moduleHref)} ${childArgs}`
    : `${quote(nodeBin)} ${CODE_MODE_RUNNER_SUBCOMMAND} ${childArgs}`;
  // Host node.exe cannot run inside wsl-bwrap, so Windows code mode enters
  // the native restricted-token jail when its helper exists, otherwise falls
  // back according to the policy (allow-unsandboxed or fail closed), never to
  // the WSL path bash uses. When that jail cannot establish its write grants
  // the wrap refuses to launch; the caller can still run the script in the
  // in-process WASM runtime rather than spawning an unconfined host process.
  const winAclHelper = isWin ? jobObjectLauncherPath() : null;
  const wrapped = wrapCommand(
    inner,
    policy,
    isWin ? (winAclHelper ? { backend: "win32-acl", jobobjectPath: winAclHelper } : { backend: "none" }) : undefined,
  );

  if (!wrapped.sandboxed && wrapped.unavailable !== undefined && wrapped.warning === undefined) {
    state.sandboxDenied = true;
    state.error = wrapped.command;
    try {
      await fs.rm(dir, { recursive: true, force: true });
    } catch {
      /* non-fatal */
    }
    return {
      result: undefined,
      stdoutLines: [],
      stderrLines: [],
      error: state.error,
      sandboxDenied: true,
      storeWrites: undefined,
    };
  }

  const shell = wrapped.shell ?? (isWin ? (process.env.COMSPEC ?? "cmd.exe") : "/bin/sh");
  const shellArgs = wrapped.shellArgs ?? (isWin ? ["/d", "/s", "/c"] : ["-c"]);
  const hostRunner = { shell, shellArgs, command: wrapped.command };

  try {
    await runSubprocessProcess({
      hostRunner,
      ctx,
      electronAsNode,
      timeout,
      api,
      maxToolCalls,
      state,
    });
  } finally {
    // Best-effort cleanup of the staged temp dir.
    try {
      await fs.rm(dir, { recursive: true, force: true });
    } catch {
      /* non-fatal */
    }
  }

  return {
    result: state.result,
    stdoutLines: state.stdoutLines,
    stderrLines: state.stderrLines,
    ...(state.error !== undefined ? { error: state.error } : {}),
    ...(state.storeWrites !== undefined ? { storeWrites: state.storeWrites } : {}),
  };
}

/** Minimal POSIX single-quote escaping for a single argv token embedded in the
 * `sh -c` command string the sandbox wrap runs. */
function shellQuoteArg(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function windowsQuoteArg(s: string): string {
  if (s.length > 0 && !/[\s"]/u.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`;
}

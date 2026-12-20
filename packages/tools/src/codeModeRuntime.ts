// code_mode execution runtimes: the in-process vm runtime (opt-in) and the
// default subprocess runtime, plus the staged runner source and its wire
// protocol. Extracted from code_mode.ts — the tool definition, API assembly,
// and result shaping live there; everything about running user code lives
// here.

import vm from "node:vm";
import { spawn } from "node:child_process";
import type { ToolContext } from "@codepilot/toolkernel/types.js";
import { resolveSandbox, refreshGitProtectedSubpaths, wrapCommand, modelShellEnv } from "@codepilot/sandbox/sandbox.js";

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
  tools?: {
    search(query?: string | { query?: string }): Promise<string>;
    describe(name: string | { name: string }): Promise<string>;
    call(name: string | { name: string }, args?: Record<string, unknown>): Promise<string>;
  };
  /** Spawn a one-shot subagent from inside a script: full permissioned child
   * run, resolved when it finishes. Structured returns travel as parsed JSON
   * when `schema` is given. Absent when the session wires no runner — the
   * global simply does not exist in the sandbox then. */
  agent?: (prompt: string, options?: Record<string, unknown>) => Promise<unknown>;
  /** One bare model call — no tools, no history. Cheap composition glue for
   * scripts that need a judgment or a rewrite mid-flow. */
  llm?: (prompt: string, options?: Record<string, unknown>) => Promise<unknown>;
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
  fetch?: (url: string, init?: Record<string, unknown>) => Promise<unknown>;
  /** Internal: abort all live workers. Not exposed to the sandbox — the
   * exposure lists below enumerate exactly what scripts may see. */
  closeWorkers?: () => Promise<void>;
};

/** Curated helper names — IPC + vm globals. */
const API_METHODS = [
  "readFile",
  "writeFile",
  "editFile",
  "bash",
  "grep",
  "glob",
  "ls",
  "readArtifact",
] as const satisfies ReadonlyArray<keyof CodeModeApi>;

/** The common outcome of either runtime: the final expression value (or
 * undefined), captured console output, and an error message if the code threw
 * or the runtime failed. */
export interface RunOutcome {
  result: unknown;
  stdoutLines: string[];
  stderrLines: string[];
  error?: string;
  /** Present only on a successful run: the script's store mutations, applied
   * to the backing store by the caller. Failed runs report nothing, so a
   * script that throws never persists half of its writes. */
  storeWrites?: { set: Record<string, unknown>; delete: string[] };
}

// ---------------------------------------------------------------------------
// Runtime: in-process vm (opt-in)
// ---------------------------------------------------------------------------

export async function runInVm(
  code: string,
  timeout: number,
  api: CodeModeApi,
  signal: AbortSignal | undefined,
  storeSnapshot: Record<string, unknown>,
  maxToolCalls?: number,
): Promise<RunOutcome> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  // An in-process run cannot be killed: a CPU-bound loop wedges the event
  // loop no matter what (that is what the subprocess runtime is for). The
  // guard + race below cover the realistic hang — awaiting forever: past the
  // deadline (or an abort) every helper rejects and the run returns.
  let expired: string | undefined;
  let toolCallCount = 0;
  const guard =
    (fn: (...a: never[]) => Promise<unknown>) =>
    async (...a: unknown[]): Promise<unknown> => {
      if (expired) throw new Error(expired);
      toolCallCount += 1;
      if (maxToolCalls !== undefined && toolCallCount > maxToolCalls) {
        throw new Error(`Execution exceeded its tool-call limit of ${maxToolCalls}.`);
      }
      return fn(...(a as never[]));
    };

  const sandbox = Object.create(null) as Record<string, unknown>;
  for (const name of API_METHODS) sandbox[name] = guard(api[name]);
  if (api.tools) {
    sandbox.tools = {
      search: guard(api.tools.search),
      describe: guard(api.tools.describe),
      call: guard(api.tools.call),
    };
  }
  if (api.agent) sandbox.agent = guard(api.agent);
  if (api.llm) sandbox.llm = guard(api.llm);
  if (api.fetch) sandbox.fetch = guard(api.fetch);
  if (api.agents) {
    const start = api.agents.start.bind(api.agents);
    const ask = api.agents.ask.bind(api.agents);
    const close = api.agents.close.bind(api.agents);
    sandbox.agents = {
      start: async (options?: Record<string, unknown>) => {
        const id = await start(options);
        return {
          ask: (prompt: string, opts?: Record<string, unknown>) => ask(id, prompt, opts),
          close: () => close(id),
        };
      },
    };
  }

  // Script store, same semantics as the subprocess runtime: synchronous local
  // mutations tracked as writes, reported only when the run succeeds.
  const STORE_MAX_VALUE_CHARS = 256 * 1024;
  const STORE_MAX_TOTAL_CHARS = 1024 * 1024;
  const storeState: Record<string, unknown> = JSON.parse(JSON.stringify(storeSnapshot ?? {})) as Record<string, unknown>;
  const storeDirty = new Set<string>();
  const storeDeleted = new Set<string>();
  const storeTotalChars = (): number => {
    let n = 0;
    for (const k of Object.keys(storeState)) n += JSON.stringify(storeState[k]).length;
    return n;
  };
  const exitSentinel = { codemodeExit: true };
  sandbox.store = (key: string, value: unknown): void => {
    if (typeof key !== "string" || key.length === 0) throw new Error("store key must be a non-empty string");
    if (value === undefined) {
      delete storeState[key];
      storeDirty.delete(key);
      storeDeleted.add(key);
      return;
    }
    const json = JSON.stringify(value);
    if (json === undefined) throw new Error("store value must be JSON-serializable");
    if (json.length > STORE_MAX_VALUE_CHARS) throw new RangeError("store value exceeds 256 Ki characters of JSON");
    const had = key in storeState;
    const prior = storeState[key];
    storeState[key] = JSON.parse(json);
    if (storeTotalChars() > STORE_MAX_TOTAL_CHARS) {
      if (had) storeState[key] = prior;
      else delete storeState[key];
      throw new RangeError("store exceeds 1 Mi characters of JSON in total");
    }
    storeDeleted.delete(key);
    storeDirty.add(key);
  };
  sandbox.load = (key: string): unknown => {
    if (!(key in storeState)) return undefined;
    return JSON.parse(JSON.stringify(storeState[key]));
  };
  sandbox.exit = (): never => {
    throw exitSentinel;
  };
  sandbox.console = {
    log(...args: unknown[]) {
      stdoutLines.push(args.map(String).join(" "));
    },
    error(...args: unknown[]) {
      stderrLines.push(args.map(String).join(" "));
    },
    warn(...args: unknown[]) {
      stderrLines.push(args.map(String).join(" "));
    },
  };

  const vmCtx = vm.createContext(sandbox, {
    name: "code_mode",
    codeGeneration: { strings: false, wasm: false },
  });

  // Wrap user code in an async IIFE so top-level await works.
  const wrapped = `(async () => {\n${code}\n})()`;

  let result: unknown;
  let error: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectRace: ((err: Error) => void) | undefined;
  const onAbort = (): void => {
    expired = "aborted";
    rejectRace?.(new Error("aborted"));
  };
  try {
    const script = new vm.Script(wrapped, { filename: "code_mode.js" });
    // The vm `timeout` option bounds only the synchronous portion (which, for
    // an async IIFE without a sync infinite loop, is just promise creation).
    // The race below is what bounds async execution.
    const promise: Promise<unknown> = script.runInContext(vmCtx, {
      timeout,
      breakOnSigint: false,
    });
    // Silence the loser's late settlement so a post-timeout rejection does not
    // surface as an unhandled rejection.
    promise.then(
      () => undefined,
      () => undefined,
    );
    result = await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        rejectRace = reject;
        timer = setTimeout(() => {
          expired = `code_mode timed out after ${timeout}ms`;
          reject(new Error(expired));
        }, timeout);
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } catch (err) {
    if (err !== exitSentinel) {
      error = err instanceof Error ? err.message : String(err);
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
  const storeWrites =
    error === undefined && (storeDirty.size > 0 || storeDeleted.size > 0)
      ? {
          set: Object.fromEntries([...storeDirty].map((k) => [k, storeState[k]])),
          delete: [...storeDeleted],
        }
      : undefined;
  return {
    result,
    stdoutLines,
    stderrLines,
    ...(error !== undefined ? { error } : {}),
    ...(storeWrites !== undefined ? { storeWrites } : {}),
  };
}

// ---------------------------------------------------------------------------
// Runtime: subprocess (default, OS-sandboxed)
// ---------------------------------------------------------------------------

// The runner executed inside the child Node process. It reads the user code
// from a file (argv[2]), exposes the same API surface as the vm runtime, and
// talks to the parent over a tiny line-delimited JSON protocol on stdio:
//   child → parent (stdout):
//     {"t":"call","id":N,"fn":"readFile","args":[...]}  request a tool call
//     {"t":"log","stream":"out"|"err","text":"..."}      console output
//     {"t":"done","ok":true,"result":<json>}             final value
//     {"t":"done","ok":false,"error":"..."}              threw
//   parent → child (stdin):
//     {"t":"reply","id":N,"ok":true,"value":<json>}      tool call result
//     {"t":"reply","id":N,"ok":false,"error":"..."}      tool call failed
// Each API method serialises a `call`, parks a promise keyed by id, and
// resolves when the matching `reply` arrives — reproducing the in-process
// async contract (string result, thrown Error on isError) over IPC.
const RUNNER_SOURCE = `
"use strict";
const fs = require("node:fs");
const API = ${JSON.stringify(API_METHODS)};
const HAS_TOOLS = process.argv[3] === "1";
const HAS_AGENT = process.argv[5] === "1";
const HAS_LLM = process.argv[6] === "1";
const HAS_AGENTS = process.argv[7] === "1";
const HAS_FETCH = process.argv[8] === "1";
const userCode = fs.readFileSync(process.argv[2], "utf-8");

// Script store: the snapshot is handed in as a JSON file (argv[4], "-" for
// none). Mutations stay in-memory; the done frame reports them and the parent
// applies them only when the run succeeds — a throwing script persists nothing.
const STORE_MAX_VALUE_CHARS = 256 * 1024;
const STORE_MAX_TOTAL_CHARS = 1024 * 1024;
const storeState = {};
const storePath = process.argv[4];
if (storePath && storePath !== "-") {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath, "utf-8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) Object.assign(storeState, parsed);
  } catch { /* missing or corrupt snapshot reads as empty */ }
}
const storeDirty = new Set();
const storeDeleted = new Set();
function storeTotalChars() {
  let n = 0;
  for (const k of Object.keys(storeState)) n += JSON.stringify(storeState[k]).length;
  return n;
}
function storeWritesReport() {
  const set = {};
  for (const k of storeDirty) set[k] = storeState[k];
  return { set, delete: [...storeDeleted] };
}
const exitSentinel = { codemodeExit: true };

let seq = 0;
const pending = new Map();
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
function callParent(fn, args) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ t: "call", id, fn, args });
  });
}

// Drain line-delimited replies from stdin.
let buf = "";
process.stdin.setEncoding("utf-8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.t === "reply") {
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.value);
      else p.reject(new Error(msg.error || "tool call failed"));
    }
  }
});

const sandbox = { console: {
  log: (...a) => send({ t: "log", stream: "out", text: a.map(String).join(" ") }),
  error: (...a) => send({ t: "log", stream: "err", text: a.map(String).join(" ") }),
  warn: (...a) => send({ t: "log", stream: "err", text: a.map(String).join(" ") }),
} };
sandbox.store = (key, value) => {
  if (typeof key !== "string" || key.length === 0) throw new Error("store key must be a non-empty string");
  if (value === undefined) {
    delete storeState[key];
    storeDirty.delete(key);
    storeDeleted.add(key);
    return;
  }
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error("store value must be JSON-serializable");
  if (json.length > STORE_MAX_VALUE_CHARS) throw new RangeError("store value exceeds 256 Ki characters of JSON");
  const had = key in storeState;
  const prior = storeState[key];
  storeState[key] = JSON.parse(json);
  if (storeTotalChars() > STORE_MAX_TOTAL_CHARS) {
    if (had) storeState[key] = prior; else delete storeState[key];
    throw new RangeError("store exceeds 1 Mi characters of JSON in total");
  }
  storeDeleted.delete(key);
  storeDirty.add(key);
};
sandbox.load = (key) => {
  if (!(key in storeState)) return undefined;
  return JSON.parse(JSON.stringify(storeState[key]));
};
sandbox.exit = () => { throw exitSentinel; };
for (const fn of API) sandbox[fn] = (...args) => callParent(fn, args);
if (HAS_TOOLS) {
  sandbox.tools = {
    search: (query) => callParent("tools_search", [query]),
    describe: (name) => callParent("tools_describe", [name]),
    call: (name, args) => callParent("tools_call", [name, args]),
  };
}
if (HAS_AGENT) {
  sandbox.agent = (prompt, options) => callParent("agent", [prompt, options]);
}
if (HAS_LLM) {
  sandbox.llm = (prompt, options) => callParent("llm", [prompt, options]);
}
if (HAS_FETCH) {
  // Pure data both runtimes: the parent computes ok; binary bodies ride the
  // bodyBase64 field; scripts JSON.parse(bodyText) for the dominant API case.
  sandbox.fetch = (url, init) => callParent("fetch", [url, init]);
}
if (HAS_AGENTS) {
  sandbox.agents = {
    start: async (options) => {
      const id = await callParent("agents_start", [options]);
      return {
        ask: (prompt, opts) => callParent("agents_ask", [id, prompt, opts]),
        close: () => callParent("agents_close", [id]),
      };
    },
  };
}

(async () => {
  const vm = require("node:vm");
  const ctx = vm.createContext(Object.assign(Object.create(null), sandbox), {
    codeGeneration: { strings: false, wasm: false },
  });
  try {
    const wrapped = "(async () => {\\n" + userCode + "\\n})()";
    const result = await vm.runInContext(wrapped, ctx, { filename: "code_mode.js" });
    let json;
    try { json = result === undefined ? undefined : JSON.parse(JSON.stringify(result)); }
    catch { json = String(result); }
    send({ t: "done", ok: true, result: json, storeWrites: storeWritesReport() });
  } catch (err) {
    if (err === exitSentinel) {
      send({ t: "done", ok: true, result: undefined, storeWrites: storeWritesReport() });
    } else {
      send({ t: "done", ok: false, error: err && err.message ? err.message : String(err) });
    }
  }
})();
`;

/** Hidden CLI subcommand used when running code_mode subprocesses from a compiled binary. */
const CODE_MODE_RUNNER_SUBCOMMAND = "__code-mode-runner";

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

  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  const policy = refreshGitProtectedSubpaths(ctx.sandbox ?? resolveSandbox(undefined, ctx.cwd));
  // Private tmp bind-mounts over /tmp inside the jail, so a runner staged in
  // the host temp directory is invisible to the child (MODULE_NOT_FOUND).
  // The session scratch dir and the policy scratch root are bind-mounted at
  // their real paths and stay readable.
  const base = ctx.scratchDir ?? (policy.tmpWrite === "private" ? policy.scratchDir : os.tmpdir());
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, "codemode-"));
  const runnerPath = path.join(dir, "runner.cjs");
  const codePath = path.join(dir, "user.js");
  const storeSnapshotPath = path.join(dir, "store.json");
  await fs.writeFile(runnerPath, RUNNER_SOURCE, "utf-8");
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
  const electronAsNode = typeof (process.versions as { electron?: string }).electron === "string";
  const isJsRuntime =
    execBase === "node" || execBase === "node.exe" || execBase === "bun" || execBase === "bun.exe" || electronAsNode;
  const inner = isJsRuntime
    ? `${shellQuoteArg(nodeBin)} ${shellQuoteArg(runnerPath)} ${shellQuoteArg(codePath)} ${hasTools} ${shellQuoteArg(storeSnapshotPath)} ${hasAgent} ${hasLlm} ${hasAgents} ${hasFetch}`
    : `${shellQuoteArg(nodeBin)} ${CODE_MODE_RUNNER_SUBCOMMAND} ${shellQuoteArg(runnerPath)} ${shellQuoteArg(codePath)} ${hasTools} ${shellQuoteArg(storeSnapshotPath)} ${hasAgent} ${hasLlm} ${hasAgents} ${hasFetch}`;
  const wrapped = wrapCommand(inner, policy);

  const isWin = process.platform === "win32";
  const shell =
    wrapped.shell ?? (isWin ? (process.env.COMSPEC ?? "cmd.exe") : "/bin/sh");
  const shellArgs = wrapped.shellArgs ?? (isWin ? ["/d", "/s", "/c"] : ["-c"]);
  // On Windows the runner is this host's Node. wsl-bwrap is a Linux jail and
  // cannot execute node.exe (the distro often has no Linux node either), and
  // cmd.exe does not understand the POSIX quotes in the wrapped command line.
  // The script already runs in a vm context with no require/fs; nested bash()
  // calls still go through the host sandbox.
  const runnerArgs = isJsRuntime
    ? [runnerPath, codePath, hasTools, storeSnapshotPath, hasAgent, hasLlm, hasAgents, hasFetch]
    : [CODE_MODE_RUNNER_SUBCOMMAND, runnerPath, codePath, hasTools, storeSnapshotPath, hasAgent, hasLlm, hasAgents, hasFetch];
  const hostRunner = isWin
    ? { command: nodeBin, args: runnerArgs }
    : { command: shell, args: [...shellArgs, wrapped.command] };

  let result: unknown;
  let error: string | undefined;
  let storeWrites: RunOutcome["storeWrites"];
  let toolCallCount = 0;

  await new Promise<void>((resolve) => {
    const child = spawn(hostRunner.command, hostRunner.args, {
      cwd: ctx.cwd,
      env: electronAsNode
        ? { ...modelShellEnv(process.env, ctx.config?.shellEnv), ELECTRON_RUN_AS_NODE: "1" }
        : modelShellEnv(process.env, ctx.config?.shellEnv),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // Windows `detached` drops wsl.exe's pipes. Process-group kill is Unix-only.
      detached: process.platform !== "win32",
    });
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
        child.stdin.write(JSON.stringify(obj) + "\n");
      } catch {
        /* child gone */
      }
    };

    const handleMessage = async (msg: Record<string, unknown>): Promise<void> => {
      if (msg.t === "log") {
        const text = String(msg.text ?? "");
        if (msg.stream === "err") stderrLines.push(text);
        else stdoutLines.push(text);
        return;
      }
      if (msg.t === "call") {
        const id = msg.id;
        const fn = String(msg.fn);
        const args = Array.isArray(msg.args) ? msg.args : [];
        toolCallCount += 1;
        if (maxToolCalls !== undefined && toolCallCount > maxToolCalls) {
          // Every later call rejects the same way, so a script that catches
          // this still cannot make progress — it must finish or throw.
          reply({ t: "reply", id, ok: false, error: `Execution exceeded its tool-call limit of ${maxToolCalls}.` });
          return;
        }
        try {
          let value: unknown;
          if ((API_METHODS as ReadonlyArray<string>).includes(fn)) {
            value = await (api[fn as keyof CodeModeApi] as (
              ...a: unknown[]
            ) => Promise<unknown>)(...args);
          } else if (fn === "tools_search" && api.tools) {
            // Pass the raw argument through — the VM-side API accepts both a
            // bare string and the { query } / { name } object form, and
            // reports anything else as a clear error.
            value = await api.tools.search(
              args[0] as string | { query?: string } | undefined,
            );
          } else if (fn === "tools_describe" && api.tools) {
            value = await api.tools.describe(args[0] as string | { name: string });
          } else if (fn === "tools_call" && api.tools) {
            value = await api.tools.call(
              args[0] as string | { name: string },
              args[1] as Record<string, unknown> | undefined,
            );
          } else if (fn === "agent" && api.agent) {
            value = await api.agent(
              args[0] as string,
              args[1] as Record<string, unknown> | undefined,
            );
          } else if (fn === "llm" && api.llm) {
            value = await api.llm(
              args[0] as string,
              args[1] as Record<string, unknown> | undefined,
            );
          } else if (fn === "agents_start" && api.agents) {
            value = await api.agents.start(args[0] as Record<string, unknown> | undefined);
          } else if (fn === "agents_ask" && api.agents) {
            value = await api.agents.ask(
              args[0] as string,
              args[1] as string,
              args[2] as Record<string, unknown> | undefined,
            );
          } else if (fn === "agents_close" && api.agents) {
            value = await api.agents.close(args[0] as string);
          } else if (fn === "fetch" && api.fetch) {
            value = await api.fetch(
              args[0] as string,
              args[1] as Record<string, unknown> | undefined,
            );
          } else {
            reply({ t: "reply", id, ok: false, error: `unknown API ${fn}` });
            return;
          }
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
        done = true;
        if (msg.ok) {
          result = msg.result;
          const sw = msg.storeWrites as { set?: unknown; delete?: unknown } | undefined;
          if (sw && typeof sw === "object" && sw.set && typeof sw.set === "object" && Array.isArray(sw.delete)) {
            storeWrites = { set: sw.set as Record<string, unknown>, delete: sw.delete as string[] };
          }
        } else {
          error = String(msg.error ?? "code_mode subprocess failed");
        }
        finish();
      }
    };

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
          stdoutLines.push(line);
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
      if (!done) error = err instanceof Error ? err.message : String(err);
      finish();
    });
    child.on("close", () => {
      // If the child exited without a `done` frame, surface any stderr as the
      // error (e.g. the sandbox refused to launch the runner).
      if (!done && error === undefined) {
        error = errBuf.trim() || "code_mode subprocess exited without a result";
      } else if (errBuf.trim()) {
        for (const l of errBuf.trimEnd().split("\n")) stderrLines.push(l);
      }
      finish();
    });

    const terminate = (): void => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
      }
    };
    const onAbort = (): void => {
      if (!done) error = "aborted";
      terminate();
    };
    const timer = setTimeout(() => {
      if (!done) error = `code_mode timed out after ${timeout}ms`;
      terminate();
    }, timeout);
    if (ctx.signal) {
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener("abort", onAbort);
    }
  });

  // Best-effort cleanup of the staged temp dir.
  try {
    await fs.rm(dir, { recursive: true, force: true });
  } catch {
    /* non-fatal */
  }

  return {
    result,
    stdoutLines,
    stderrLines,
    ...(error !== undefined ? { error } : {}),
    ...(storeWrites !== undefined ? { storeWrites } : {}),
  };
}

/** Minimal POSIX single-quote escaping for a single argv token embedded in the
 * `sh -c` command string the sandbox wrap runs. */
function shellQuoteArg(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

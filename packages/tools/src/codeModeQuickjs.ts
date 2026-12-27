// QuickJS-WASM engine for code_mode. Guest code sees only JSON-marshalled host
// calls; memory, stack, interrupt ticks, and wall-clock time are bounded.

import { readFileSync } from "node:fs";
import {
  RELEASE_SYNC,
  getQuickJS,
  newQuickJSWASMModule,
  newVariant,
  shouldInterruptAfterDeadline,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
  type QuickJSRuntime,
} from "quickjs-emscripten";
import { codeModeWasmVfs } from "./codeModeWasmVfs.generated.js";
import type { CodeModeApi, RunOutcome } from "./codeModeRuntime.js";

const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const MAX_STACK_BYTES = 1024 * 1024;
const STORE_MAX_VALUE_CHARS = 256 * 1024;
const STORE_MAX_TOTAL_CHARS = 1024 * 1024;
const EXIT_MESSAGE = "__CODE_MODE_EXIT__";

const API_METHODS = ["readFile", "writeFile", "editFile", "bash", "grep", "glob", "ls", "readArtifact"] as const satisfies ReadonlyArray<keyof CodeModeApi>;

export type CodeModeHost = {
  api: CodeModeApi;
  storeSnapshot: Record<string, unknown>;
  maxToolCalls?: number | undefined;
  signal?: AbortSignal | undefined;
};

type CodeModeState = {
  stdoutLines: string[];
  stderrLines: string[];
  storeState: Record<string, unknown>;
  storeDirty: Set<string>;
  storeDeleted: Set<string>;
  toolCallCount: number;
  expired: string | undefined;
};

function wasmBytes(): ArrayBuffer | undefined {
  if (codeModeWasmVfs.wasm) {
    const buf = readFileSync(codeModeWasmVfs.wasm);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  return undefined;
}

let modulePromise: Promise<QuickJSWASMModule> | undefined;

async function loadModule(): Promise<QuickJSWASMModule> {
  if (!modulePromise) {
    modulePromise = (async () => {
      const embedded = wasmBytes();
      if (embedded) {
        return newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmBinary: embedded }));
      }
      return getQuickJS();
    })();
  }
  return modulePromise;
}

function dumpError(ctx: QuickJSContext, handle: QuickJSHandle): string {
  const dumped = ctx.dump(handle);
  if (dumped && typeof dumped === "object" && "message" in dumped && typeof dumped.message === "string") {
    return dumped.message;
  }
  return typeof dumped === "string" ? dumped : String(dumped);
}

function jsonSafe(value: unknown): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return String(value);
  }
}

function prelude(api: CodeModeApi): string {
  const helpers = API_METHODS.map((name) => `function ${name}(...args) { return __cp_call(${JSON.stringify(name)}, args); }`).join("\n");
  const tools = api.tools
    ? `
const tools = {
  search: (...args) => __cp_call("tools_search", args),
  describe: (...args) => __cp_call("tools_describe", args),
  call: (...args) => __cp_call("tools_call", args),
};`
    : "";
  const agent = api.agent ? `function agent(...args) { return __cp_call("agent", args); }` : "";
  const llm = api.llm ? `function llm(...args) { return __cp_call("llm", args); }` : "";
  const fetchFn = api.fetch ? `function fetch(...args) { return __cp_call("fetch", args); }` : "";
  const agents = api.agents
    ? `
const agents = {
  start: async (options) => {
    const id = await __cp_call("agents_start", [options]);
    return {
      ask: (prompt, opts) => __cp_call("agents_ask", [id, prompt, opts]),
      close: () => __cp_call("agents_close", [id]),
    };
  },
};`
    : "";
  return `
${helpers}
${tools}
${agent}
${llm}
${fetchFn}
${agents}
function __cp_call(name, args) {
  const packed = (args ?? []).map((v) => (v === undefined ? { __cp_undef: true } : v));
  return __cp_host(name, JSON.stringify(packed)).then((raw) => {
    const msg = JSON.parse(raw);
    if (!msg.ok) throw new Error(msg.error || "host call failed");
    return msg.value;
  });
}
function store(key, value) {
  if (value === undefined) __cp_sync("store_delete", JSON.stringify([key]));
  else __cp_sync("store", JSON.stringify([key, value]));
}
function load(key) {
  const raw = __cp_sync("load", JSON.stringify([key]));
  return raw === undefined ? undefined : JSON.parse(raw);
}
function exit() { __cp_sync("exit", "[]"); throw new Error(${JSON.stringify(EXIT_MESSAGE)}); }
const console = {
  log: (...args) => { __cp_sync("console_log", JSON.stringify(args.map(String))); },
  error: (...args) => { __cp_sync("console_error", JSON.stringify(args.map(String))); },
  warn: (...args) => { __cp_sync("console_error", JSON.stringify(args.map(String))); },
};
`;
}

function storeTotalChars(storeState: Record<string, unknown>): number {
  let n = 0;
  for (const k of Object.keys(storeState)) n += JSON.stringify(storeState[k]).length;
  return n;
}

function fail(error: string): string {
  return JSON.stringify({ ok: false, error });
}

function ok(value: unknown): string {
  return JSON.stringify(value === undefined ? { ok: true } : { ok: true, value: jsonSafe(value) });
}

function dispatchSync(name: string, args: unknown[], state: CodeModeState): unknown {
  if (state.expired) throw new Error(state.expired);
  if (name === "console_log" || name === "console_error") {
    const line = args.map(String).join(" ");
    if (name === "console_error") state.stderrLines.push(line);
    else state.stdoutLines.push(line);
    return undefined;
  }
  if (name === "exit") return undefined;
  if (name === "store_delete") {
    const key = args[0];
    if (typeof key !== "string" || key.length === 0) throw new Error("store key must be a non-empty string");
    delete state.storeState[key];
    state.storeDirty.delete(key);
    state.storeDeleted.add(key);
    return undefined;
  }
  if (name === "store") {
    const key = args[0];
    const value = args[1];
    if (typeof key !== "string" || key.length === 0) throw new Error("store key must be a non-empty string");
    if (value === undefined) {
      delete state.storeState[key];
      state.storeDirty.delete(key);
      state.storeDeleted.add(key);
      return undefined;
    }
    const json = JSON.stringify(value);
    if (json === undefined) throw new Error("store value must be JSON-serializable");
    if (json.length > STORE_MAX_VALUE_CHARS) throw new RangeError("store value exceeds 256 Ki characters of JSON");
    const had = key in state.storeState;
    const prior = state.storeState[key];
    state.storeState[key] = JSON.parse(json);
    if (storeTotalChars(state.storeState) > STORE_MAX_TOTAL_CHARS) {
      if (had) state.storeState[key] = prior;
      else delete state.storeState[key];
      throw new RangeError("store exceeds 1 Mi characters of JSON in total");
    }
    state.storeDeleted.delete(key);
    state.storeDirty.add(key);
    return undefined;
  }
  if (name === "load") {
    const key = args[0];
    if (typeof key !== "string" || !(key in state.storeState)) return undefined;
    return JSON.parse(JSON.stringify(state.storeState[key]));
  }
  throw new Error(`unknown sync API ${name}`);
}

async function dispatchHostCall(name: string, args: unknown[], host: CodeModeHost, state: CodeModeState): Promise<string> {
  if (state.expired) return fail(state.expired);
  state.toolCallCount += 1;
  if (host.maxToolCalls !== undefined && state.toolCallCount > host.maxToolCalls) {
    return fail(`Execution exceeded its tool-call limit of ${host.maxToolCalls}.`);
  }
  try {
    const api = host.api;
    let value: unknown;
    if ((API_METHODS as ReadonlyArray<string>).includes(name)) {
      const packed = [...args];
      while (packed.length > 0 && packed[packed.length - 1] === undefined) packed.pop();
      value = await (api[name as keyof CodeModeApi] as (...a: unknown[]) => Promise<unknown>)(...packed);
    } else if (name === "tools_search" && api.tools) {
      value = await api.tools.search(args[0] as string | { query?: string | undefined } | undefined);
    } else if (name === "tools_describe" && api.tools) {
      value = await api.tools.describe(args[0] as string | { name: string });
    } else if (name === "tools_call" && api.tools) {
      value = await api.tools.call(args[0] as string | { name: string }, args[1] as Record<string, unknown> | undefined);
    } else if (name === "agent" && api.agent) {
      value = await api.agent(args[0] as string, args[1] as Record<string, unknown> | undefined);
    } else if (name === "llm" && api.llm) {
      value = await api.llm(args[0] as string, args[1] as Record<string, unknown> | undefined);
    } else if (name === "agents_start" && api.agents) {
      value = await api.agents.start(args[0] as Record<string, unknown> | undefined);
    } else if (name === "agents_ask" && api.agents) {
      value = await api.agents.ask(args[0] as string, args[1] as string, args[2] as Record<string, unknown> | undefined);
    } else if (name === "agents_close" && api.agents) {
      value = await api.agents.close(args[0] as string);
    } else if (name === "fetch" && api.fetch) {
      value = await api.fetch(args[0] as string, args[1] as Record<string, unknown> | undefined);
    } else {
      return fail(`unknown API ${name}`);
    }
    if (state.expired) return fail(state.expired);
    return ok(value);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

function installSyncBinding(context: QuickJSContext, state: CodeModeState): void {
  const syncFn = context.newFunction("__cp_sync", (nameHandle, argsHandle) => {
    const name = context.getString(nameHandle);
    const args = JSON.parse(context.getString(argsHandle)) as unknown[];
    const value = dispatchSync(name, args, state);
    if (value === undefined) return context.undefined;
    return context.newString(JSON.stringify(value));
  });
  context.setProp(context.global, "__cp_sync", syncFn);
  syncFn.dispose();
}

function installHostBinding(context: QuickJSContext, runtime: QuickJSRuntime, host: CodeModeHost, state: CodeModeState): Set<QuickJSDeferredPromise> {
  const liveDeferreds = new Set<QuickJSDeferredPromise>();
  const hostFn = context.newFunction("__cp_host", (nameHandle, argsHandle) => {
    const name = context.getString(nameHandle);
    const packed = JSON.parse(context.getString(argsHandle)) as unknown[];
    const args = packed.map((v) =>
      v && typeof v === "object" && !Array.isArray(v) && (v as { __cp_undef?: boolean | undefined }).__cp_undef === true ? undefined : v,
    );
    const deferred = context.newPromise();
    liveDeferreds.add(deferred);
    void dispatchHostCall(name, args, host, state).then((raw) => {
      if (!context.alive || !deferred.alive) return;
      const valueHandle = context.newString(raw);
      deferred.resolve(valueHandle);
      valueHandle.dispose();
      liveDeferreds.delete(deferred);
      deferred.dispose();
      runtime.executePendingJobs();
    });
    return deferred.handle;
  });
  context.setProp(context.global, "__cp_host", hostFn);
  hostFn.dispose();
  return liveDeferreds;
}

async function evaluateQuickJs(
  code: string,
  context: QuickJSContext,
  runtime: QuickJSRuntime,
  host: CodeModeHost,
  state: CodeModeState,
  timeout: number,
  liveDeferreds: Set<QuickJSDeferredPromise>,
): Promise<{ result: unknown; error: string | undefined }> {
  let result: unknown;
  let error: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pump: ReturnType<typeof setInterval> | undefined;
  let pendingEval: Promise<unknown> | undefined;
  let rejectRace: ((err: Error) => void) | undefined;
  const onAbort = (): void => {
    state.expired = "aborted";
    rejectRace?.(new Error("aborted"));
  };

  const pumpJobs = (): void => {
    try {
      runtime.executePendingJobs();
    } catch {
      /* interrupt or dispose during pump */
    }
  };

  try {
    const pre = context.evalCode(prelude(host.api), "code_mode_prelude.js");
    if (pre.error) {
      error = dumpError(context, pre.error);
      pre.error.dispose();
    } else {
      pre.value.dispose();
      const wrapped = `(async () => {\n${code}\n})()`;
      const evaled = context.evalCode(wrapped, "codeMode.js");
      if (evaled.error) {
        error = dumpError(context, evaled.error);
        evaled.error.dispose();
      } else {
        const pending = context.resolvePromise(evaled.value);
        pendingEval = pending;
        evaled.value.dispose();
        pending.then(
          () => undefined,
          () => undefined,
        );
        pumpJobs();
        pump = setInterval(pumpJobs, 5);
        const settled = await Promise.race([
          pending,
          new Promise<never>((_, reject) => {
            rejectRace = reject;
            timer = setTimeout(() => {
              state.expired = `code_mode timed out after ${timeout}ms`;
              reject(new Error(state.expired));
            }, timeout);
            if (host.signal) {
              if (host.signal.aborted) onAbort();
              else host.signal.addEventListener("abort", onAbort, { once: true });
            }
          }),
        ]);
        if (settled.error) {
          const message = dumpError(context, settled.error);
          settled.error.dispose();
          if (message !== EXIT_MESSAGE) error = state.expired ?? message;
        } else {
          result = context.dump(settled.value);
          settled.value.dispose();
        }
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message !== EXIT_MESSAGE) error = state.expired ?? message;
    if (pendingEval) {
      await Promise.race([
        pendingEval.then(
          () => undefined,
          () => undefined,
        ),
        new Promise((resolve) => setTimeout(resolve, 100)),
      ]);
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (pump) clearInterval(pump);
    if (host.signal) host.signal.removeEventListener("abort", onAbort);
    for (const deferred of liveDeferreds) {
      try {
        deferred.dispose();
      } catch {
        /* already settled */
      }
    }
    liveDeferreds.clear();
    try {
      context.dispose();
    } catch {
      /* runtime already interrupted */
    }
    try {
      runtime.dispose();
    } catch {
      /* ignore dispose races after interrupt */
    }
  }
  return { result, error };
}

export async function runInQuickJS(code: string, timeout: number, host: CodeModeHost): Promise<RunOutcome> {
  const state: CodeModeState = {
    stdoutLines: [],
    stderrLines: [],
    storeState: JSON.parse(JSON.stringify(host.storeSnapshot ?? {})) as Record<string, unknown>,
    storeDirty: new Set<string>(),
    storeDeleted: new Set<string>(),
    toolCallCount: 0,
    expired: undefined,
  };
  const deadline = Date.now() + timeout;

  const module = await loadModule();
  const runtime: QuickJSRuntime = module.newRuntime();
  runtime.setMemoryLimit(MEMORY_LIMIT_BYTES);
  runtime.setMaxStackSize(MAX_STACK_BYTES);
  runtime.setModuleLoader(() => {
    throw new Error("module loading is disabled");
  });
  const interruptByDeadline = shouldInterruptAfterDeadline(deadline);
  let interruptTicks = 0;
  const maxInterruptTicks = 5_000_000;
  runtime.setInterruptHandler((rt) => {
    interruptTicks += 1;
    if (interruptTicks > maxInterruptTicks) {
      state.expired = `code_mode exceeded its instruction budget`;
      return true;
    }
    if (state.expired) return true;
    if (host.signal?.aborted) {
      state.expired = "aborted";
      return true;
    }
    if (interruptByDeadline(rt)) {
      state.expired = `code_mode timed out after ${timeout}ms`;
      return true;
    }
    return false;
  });
  const context = runtime.newContext();
  installSyncBinding(context, state);
  const liveDeferreds = installHostBinding(context, runtime, host, state);

  const evaluated = await evaluateQuickJs(code, context, runtime, host, state, timeout, liveDeferreds);
  const result = evaluated.result;
  let error = evaluated.error;

  if (error === undefined && state.expired) error = state.expired;
  const storeWrites =
    error === undefined && (state.storeDirty.size > 0 || state.storeDeleted.size > 0)
      ? {
          set: Object.fromEntries([...state.storeDirty].map((k) => [k, state.storeState[k]])),
          delete: [...state.storeDeleted],
        }
      : undefined;
  return {
    result,
    stdoutLines: state.stdoutLines,
    stderrLines: state.stderrLines,
    ...(error !== undefined ? { error } : {}),
    ...(storeWrites !== undefined ? { storeWrites } : {}),
  };
}

export { API_METHODS as CODE_MODE_API_METHODS };

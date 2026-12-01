// code_mode: run model-generated plain JavaScript (no transpile, so TS-only
// syntax fails) against a curated tool API (readFile/writeFile/editFile/bash/
// grep/glob/ls/readArtifact). Nested helper calls use the same permission +
// hooks path as the agent loop (via ToolContext.callDeferredTool →
// executeLeafTool). OS sandbox and path guards still apply. Execute-tier /
// agent-mode only.

import { z } from "zod";
import vm from "node:vm";
import { spawn } from "node:child_process";
import type { ToolDef, ToolContext, ToolRegistry, ToolResult } from "./types.js";
import { zodToJsonSchema } from "./types.js";
import { spillHeadTail } from "./_shared.js";
import { readFileTool } from "./read_file.js";
import { writeFileTool } from "./write_file.js";
import { editFileTool } from "./edit_file.js";
import { bashTool } from "./bash.js";
import { grepTool } from "./grep.js";
import { globTool } from "./glob.js";
import { lsTool } from "./ls.js";
import { readArtifactTool } from "./read_artifact.js";
import { isDeferredWireTool } from "./wirePolicy.js";
import { filterToolsByMode } from "./modes.js";
import { resolveSandbox, refreshGitProtectedSubpaths, wrapCommand, modelShellEnv } from "../sandbox/sandbox.js";

/** Cap on `tools.search` output so huge MCP catalogs can't flood the turn. */
const TOOLS_SEARCH_CHAR_BUDGET = 4000;

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT = 30_000;
const MAX_TIMEOUT = 120_000;

const schema = z.object({
  code: z
    .string()
    .describe(
      "JavaScript code to execute (run as plain JS with no transpile — do not " +
        "use TypeScript-only syntax such as type annotations). Use `await` for " +
        "async API calls. The last expression value is returned. Use " +
        "console.log() for intermediate output."
    ),
  timeout_ms: z
    .number()
    .int()
    .positive()
    .max(MAX_TIMEOUT)
    .optional()
    .describe(
      `Max wall-clock time in ms (default ${DEFAULT_TIMEOUT}, max ${MAX_TIMEOUT}).`
    ),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Format a value for display in the tool result. */
function formatValue(v: unknown): string {
  if (v === undefined) return "";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

/** Curated helpers + optional deferred `tools` namespace. Helpers and
 * `tools.call` share the permissioned leaf path when the agent loop wires
 * `callDeferredTool`. */
type CodeModeApi = {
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
};

/** Map a helper name to the registered leaf tool + input shape. */
type HelperSpec = {
  tool: string;
  input: Record<string, unknown>;
  leaf: ToolDef;
};

function helperResultOrThrow(r: ToolResult): string {
  if (r.isError) throw new Error(r.content);
  return r.content;
}

/**
 * Run a curated helper through the nested leaf path when available.
 * The agent loop always wires `callDeferredTool` (permission + hooks) — that is
 * what makes `container: true` on the tool sound. Without it (minimal /
 * unit-test contexts), execute the leaf directly after a mode check; the leaf's
 * own sandbox/path guards still apply.
 */
async function runHelper(ctx: ToolContext, spec: HelperSpec): Promise<string> {
  if (ctx.callDeferredTool) {
    return helperResultOrThrow(
      await ctx.callDeferredTool(spec.tool, spec.input),
    );
  }
  const mode = ctx.agentMode ?? "agent";
  if (filterToolsByMode([spec.leaf], mode).length === 0) {
    throw new Error(`tool ${spec.tool} is not allowed in ${mode} mode`);
  }
  return helperResultOrThrow(
    await spec.leaf.execute(spec.input as never, ctx),
  );
}

function rankDeferred(
  tools: Array<{ name: string; description: string }>,
  query?: string,
): Array<{ name: string; description: string }> {
  const q = query?.trim().toLowerCase();
  if (!q) return tools;
  const terms = q.split(/\s+/).filter(Boolean);
  const score = (t: { name: string; description: string }): number => {
    const name = t.name.toLowerCase();
    const desc = t.description.toLowerCase();
    let s = 0;
    for (const term of terms) {
      if (name.includes(term)) s += 3;
      if (desc.includes(term)) s += 1;
    }
    return s;
  };
  return tools
    .map((t) => ({ t, s: score(t) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.t);
}

/**
 * Models habitually pass an options object (`{ name }` / `{ query }`) where a
 * bare string is expected — accept both. Anything else is a clear error
 * instead of a silently mangled "[object Object]" call.
 */
function namedStringArg(v: unknown, key: "name" | "query", sig: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    const inner = (v as Record<string, unknown>)[key];
    if (inner === undefined || inner === null) return undefined;
    if (typeof inner === "string") return inner;
  }
  throw new Error(`${sig} expects a string or an object { ${key}: string }`);
}

function buildDeferredToolsApi(
  ctx: ToolContext,
  getRegistry: () => ToolRegistry,
): NonNullable<CodeModeApi["tools"]> {
  const deferred = () => getRegistry().all().filter(isDeferredWireTool);

  return {
    async search(query?: string | { query?: string }) {
      const q = namedStringArg(query, "query", "tools.search(query?)");
      const tools = deferred();
      if (tools.length === 0) return "No deferred tools are available.";
      const ranked = rankDeferred(
        tools.map((t) => ({
          name: t.name,
          description: t.description.replace(/^\[mcp:[^\]]+\]\s*/, ""),
        })),
        q,
      );
      if (ranked.length === 0) {
        return `No deferred tools match "${q}". Omit the query to list all.`;
      }
      const out: string[] = [];
      let used = 0;
      let shown = 0;
      for (const t of ranked) {
        const line = `- ${t.name}: ${t.description}`;
        if (used + line.length > TOOLS_SEARCH_CHAR_BUDGET && shown > 0) break;
        out.push(line);
        used += line.length + 1;
        shown += 1;
      }
      const omitted = ranked.length - shown;
      const header = q
        ? `Deferred tools matching "${q}" (${ranked.length}):`
        : `Deferred tools (${tools.length}):`;
      const footer =
        omitted > 0
          ? `\n…and ${omitted} more — narrow with tools.search(query).`
          : "";
      return `${header}\n${out.join("\n")}${footer}`;
    },
    async describe(name: string | { name: string }) {
      const n = namedStringArg(name, "name", "tools.describe(name)");
      if (!n) {
        throw new Error(
          "tools.describe(name) requires a tool name — call tools.search() first to list deferred tools.",
        );
      }
      const tool = deferred().find((t) => t.name === n);
      if (!tool) {
        // Throw (not a return string) so the failure surfaces as isError —
        // a model can't tell "Unknown tool" prose from a real description.
        throw new Error(`Unknown deferred tool: ${n}. Use tools.search() first.`);
      }
      const raw =
        tool.mcpMeta?.jsonSchema && typeof tool.mcpMeta.jsonSchema === "object"
          ? tool.mcpMeta.jsonSchema
          : zodToJsonSchema(tool.inputSchema);
      return (
        `${tool.name}\n${tool.description}\n\nInput schema (JSON):\n` +
        "```json\n" +
        JSON.stringify(raw, null, 2) +
        "\n```"
      );
    },
    async call(name: string | { name: string }, args?: Record<string, unknown>) {
      const n = namedStringArg(name, "name", "tools.call(name, args)");
      if (!n) {
        throw new Error(
          "tools.call(name, args) requires a tool name — call tools.search() first to list deferred tools.",
        );
      }
      // The IPC round-trip turns an omitted second argument into null.
      if (
        args != null &&
        (typeof args !== "object" || Array.isArray(args))
      ) {
        throw new Error(
          "tools.call(name, args) — args must be a plain object matching the tool's input schema.",
        );
      }
      const tool = deferred().find((t) => t.name === n);
      if (!tool) {
        throw new Error(
          `Unknown deferred tool: ${n}. Use tools.search() / tools.describe() first.`,
        );
      }
      let r: ToolResult;
      if (ctx.callDeferredTool) {
        r = await ctx.callDeferredTool(n, args ?? {});
      } else {
        // Minimal / test contexts: mode gate + direct execute (no permission UI).
        const mode = ctx.agentMode ?? "agent";
        if (filterToolsByMode([tool], mode).length === 0) {
          throw new Error(`tool ${n} is not allowed in ${mode} mode`);
        }
        r = await tool.execute((args ?? {}) as never, ctx);
      }
      if (r.isError) throw new Error(r.content);
      return r.content;
    },
  };
}

function buildApi(
  ctx: ToolContext,
  getRegistry?: () => ToolRegistry,
): CodeModeApi {
  const api: CodeModeApi = {
    async readFile(path: string) {
      return runHelper(ctx, {
        tool: "read_file",
        input: { path },
        leaf: readFileTool,
      });
    },
    async writeFile(path: string, content: string) {
      return runHelper(ctx, {
        tool: "write_file",
        input: { path, content },
        leaf: writeFileTool,
      });
    },
    async editFile(path: string, oldStr: string, newStr: string) {
      return runHelper(ctx, {
        tool: "edit_file",
        input: { path, search: oldStr, replace: newStr },
        leaf: editFileTool,
      });
    },
    async bash(command: string, bashTimeout?: number) {
      return runHelper(ctx, {
        tool: "bash",
        input: {
          command,
          ...(bashTimeout !== undefined ? { timeout: bashTimeout } : {}),
        },
        leaf: bashTool,
      });
    },
    async grep(pattern: string, path?: string) {
      return runHelper(ctx, {
        tool: "grep",
        input: { pattern, ...(path !== undefined ? { cwd: path } : {}) },
        leaf: grepTool,
      });
    },
    async glob(pattern: string) {
      return runHelper(ctx, {
        tool: "glob",
        input: { pattern },
        leaf: globTool,
      });
    },
    async ls(path?: string) {
      return runHelper(ctx, {
        tool: "ls",
        input: path !== undefined ? { path } : {},
        leaf: lsTool,
      });
    },
    // Expose artifact slicing inside code_mode so scripts can inspect spilled
    // outputs directly instead of failing on the top-level `read_artifact` name.
    async readArtifact(ref: string, startLine?: number, maxLines?: number) {
      return runHelper(ctx, {
        tool: "read_artifact",
        input: {
          ref,
          ...(startLine !== undefined ? { startLine } : {}),
          ...(maxLines !== undefined ? { maxLines } : {}),
        },
        leaf: readArtifactTool,
      });
    },
  };
  if (getRegistry) {
    api.tools = buildDeferredToolsApi(ctx, getRegistry);
  }
  return api;
}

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
interface RunOutcome {
  result: unknown;
  stdoutLines: string[];
  stderrLines: string[];
  error?: string;
}

// ---------------------------------------------------------------------------
// Runtime: in-process vm (opt-in)
// ---------------------------------------------------------------------------

async function runInVm(
  code: string,
  timeout: number,
  api: CodeModeApi,
  signal?: AbortSignal,
): Promise<RunOutcome> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  // An in-process run cannot be killed: a CPU-bound loop wedges the event
  // loop no matter what (that is what the subprocess runtime is for). The
  // guard + race below cover the realistic hang — awaiting forever: past the
  // deadline (or an abort) every helper rejects and the run returns.
  let expired: string | undefined;
  const guard =
    (fn: (...a: never[]) => Promise<unknown>) =>
    async (...a: unknown[]): Promise<unknown> => {
      if (expired) throw new Error(expired);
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
    error = err instanceof Error ? err.message : String(err);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
  return { result, stdoutLines, stderrLines, ...(error !== undefined ? { error } : {}) };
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
const userCode = fs.readFileSync(process.argv[2], "utf-8");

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
for (const fn of API) sandbox[fn] = (...args) => callParent(fn, args);
if (HAS_TOOLS) {
  sandbox.tools = {
    search: (query) => callParent("tools_search", [query]),
    describe: (name) => callParent("tools_describe", [name]),
    call: (name, args) => callParent("tools_call", [name, args]),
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
    send({ t: "done", ok: true, result: json });
  } catch (err) {
    send({ t: "done", ok: false, error: err && err.message ? err.message : String(err) });
  }
})();
`;

/** Hidden CLI subcommand used when running code_mode subprocesses from a compiled binary. */
export const CODE_MODE_RUNNER_SUBCOMMAND = "__code-mode-runner";

async function runInSubprocess(
  code: string,
  timeout: number,
  api: CodeModeApi,
  ctx: ToolContext,
): Promise<RunOutcome> {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");

  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  // Stage the runner + the user code in a temp dir. Reads are always permitted
  // by the sandbox (`/ ro`), so the child can read its own script.
  const base = ctx.scratchDir ?? os.tmpdir();
  const dir = await fs.mkdtemp(path.join(base, "codemode-"));
  const runnerPath = path.join(dir, "runner.cjs");
  const codePath = path.join(dir, "user.js");
  await fs.writeFile(runnerPath, RUNNER_SOURCE, "utf-8");
  await fs.writeFile(codePath, code, "utf-8");

  const nodeBin = process.execPath;
  const hasTools = api.tools ? "1" : "0";
  const execBase = path.basename(nodeBin).toLowerCase();
  // Compiled binaries point process.execPath at the app itself, so dispatch via the hidden runner subcommand.
  const isJsRuntime =
    execBase === "node" || execBase === "node.exe" || execBase === "bun" || execBase === "bun.exe";
  const inner = isJsRuntime
    ? `${shellQuoteArg(nodeBin)} ${shellQuoteArg(runnerPath)} ${shellQuoteArg(codePath)} ${hasTools}`
    : `${shellQuoteArg(nodeBin)} ${CODE_MODE_RUNNER_SUBCOMMAND} ${shellQuoteArg(runnerPath)} ${shellQuoteArg(codePath)} ${hasTools}`;
  const policy = refreshGitProtectedSubpaths(ctx.sandbox ?? resolveSandbox(undefined, ctx.cwd));
  const wrapped = wrapCommand(inner, policy);

  const isWin = process.platform === "win32";
  const shell =
    wrapped.shell ?? (isWin ? (process.env.COMSPEC ?? "cmd.exe") : "/bin/sh");
  const shellArgs = wrapped.shellArgs ?? (isWin ? ["/d", "/s", "/c"] : ["-c"]);

  let result: unknown;
  let error: string | undefined;

  await new Promise<void>((resolve) => {
    const child = spawn(shell, [...shellArgs, wrapped.command], {
      cwd: ctx.cwd,
      env: modelShellEnv(process.env, ctx.config?.shellEnv),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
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
        if (msg.ok) result = msg.result;
        else error = String(msg.error ?? "code_mode subprocess failed");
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
  };
}

/** Minimal POSIX single-quote escaping for a single argv token embedded in the
 * `sh -c` command string the sandbox wrap runs. */
function shellQuoteArg(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

const CODE_MODE_DESCRIPTION =
  "Run plain JavaScript (no TypeScript) in a sandbox with async helpers: " +
  "readFile(path), writeFile(path, content), editFile(path, oldStr, newStr), " +
  "bash(command, timeoutMs?), grep(pattern, path?), glob(pattern), ls(path?), " +
  "readArtifact(ref, startLine?, maxLines?), plus tools.search/describe/call " +
  "for deferred (off-wire) tools such as MCP: search(query?) and describe(name) " +
  "take a bare string or { query } / { name }; call(name, argsObject) invokes " +
  "with an args object matching the tool's input schema. " +
  "Nested helper calls use the same permission and hooks path as top-level tools; " +
  "OS sandbox/path guards still apply (agent mode only). " +
  "Use for multi-step control flow; prefer dedicated tools for a single direct call. " +
  "Large output spills to an artifact — read slices with readArtifact " +
  "(not the top-level read_artifact tool).";

function assembleCodeModeResult(
  outcome: RunOutcome,
  codeHint: string,
  ctx: ToolContext,
): Promise<ToolResult> {
  const { result, stdoutLines, stderrLines, error } = outcome;
  const parts: string[] = [];
  if (stdoutLines.length > 0) parts.push(stdoutLines.join("\n"));
  if (stderrLines.length > 0) {
    parts.push((stdoutLines.length > 0 ? "\n" : "") + stderrLines.join("\n"));
  }
  const resultStr = formatValue(result);
  if (resultStr) {
    if (parts.length > 0) parts.push("\n");
    parts.push(resultStr);
  }
  if (error) {
    if (parts.length > 0) parts.push("\n");
    parts.push(`Error: ${error}`);
  }
  const content = parts.join("") || "(no output)";
  return spillHeadTail(ctx, content, `code_mode:${codeHint}`).then((spilled) => ({
    content: spilled.content,
    isError: error !== undefined,
    artifactRef: spilled.artifactRef,
  }));
}

/**
 * Build a `code_mode` tool bound to a live registry so deferred tools are
 * reachable via `tools.search` / `tools.describe` / `tools.call`.
 */
export function makeCodeModeTool(
  getRegistry?: () => ToolRegistry,
): ToolDef<typeof schema> {
  return {
    name: "code_mode",
    description: CODE_MODE_DESCRIPTION,
    inputSchema: schema,
    permission: "execute",
    // Container: this call has no side effect of its own — every helper /
    // tools.call goes through `ctx.callDeferredTool` → `executeLeafTool`, which
    // re-runs mode → permission → hooks for the nested call. The permission
    // engine therefore does not prompt for the wrapper (asking stacked a
    // contentless approval on top of the real one). Only sound while the agent
    // loop wires the nested runner, which it always does; a bare ctx in tests
    // falls back to direct execute under the mode check in `runHelper`.
    container: true,
    async execute(input, ctx) {
      const timeout = Math.min(input.timeout_ms ?? DEFAULT_TIMEOUT, MAX_TIMEOUT);
      const api = buildApi(ctx, getRegistry);
      const runtime = ctx.config?.codeMode?.runtime ?? "subprocess";
      const outcome =
        runtime === "vm"
          ? await runInVm(input.code, timeout, api, ctx.signal)
          : await runInSubprocess(input.code, timeout, api, ctx);
      return assembleCodeModeResult(outcome, input.code.slice(0, 80), ctx);
    },
  };
}

/** Default singleton (no registry → no `tools.*` deferred API). Prefer
 * {@link makeCodeModeTool} at session register time. */
export const codeModeTool: ToolDef<typeof schema> = makeCodeModeTool();

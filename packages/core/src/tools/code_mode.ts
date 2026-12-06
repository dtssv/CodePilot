// code_mode: run model-generated plain JavaScript (no transpile, so TS-only
// syntax fails) against a curated tool API (readFile/writeFile/editFile/bash/
// grep/glob/ls/readArtifact). Nested helper calls use the same permission +
// hooks path as the agent loop (via ToolContext.callDeferredTool →
// executeLeafTool). OS sandbox and path guards still apply. Execute-tier /
// agent-mode only.

import { z } from "zod";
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
import { isCodeModeCallableTool, isDeferredWireTool } from "./wirePolicy.js";
import { filterToolsByMode } from "./modes.js";
import { runInVm, runInSubprocess, type CodeModeApi, type RunOutcome } from "./codeModeRuntime.js";
import { readCodeModeStore, applyCodeModeStoreWrites } from "./codeModeStore.js";
import { buildSmallProvider } from "../providers/sessionProviders.js";
import { createWorkerRegistry } from "./codeModeWorkers.js";
import { apiRequestTool } from "./api_request.js";
import { rankToolSearchDocuments } from "./toolSearch.js";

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


/** Map a helper name to the registered leaf tool + input shape. */
type HelperSpec = {
  tool: string;
  input: Record<string, unknown>;
  leaf: ToolDef;
};

function helperResultOrThrow(toolName: string, r: ToolResult): string {
  if (r.isError) throw new Error(`${toolName} failed: ${r.content}`);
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
      spec.tool,
      await ctx.callDeferredTool(spec.tool, spec.input),
    );
  }
  const mode = ctx.agentMode ?? "agent";
  if (filterToolsByMode([spec.leaf], mode).length === 0) {
    throw new Error(`tool ${spec.tool} is not allowed in ${mode} mode`);
  }
  return helperResultOrThrow(
    spec.tool,
    await spec.leaf.execute(spec.input as never, ctx),
  );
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
  const callable = () => getRegistry().all().filter(isCodeModeCallableTool);

  return {
    async search(query?: string | { query?: string }) {
      const q = namedStringArg(query, "query", "tools.search(query?)");
      const tools = deferred();
      if (tools.length === 0) return "No deferred tools are available.";
      const ranked = rankToolSearchDocuments(
        tools.map((t) => ({
          name: t.name,
          description: t.description.replace(/^\[mcp:[^\]]+\]\s*/, ""),
          ...(t.mcpMeta?.server ? { namespace: t.mcpMeta.server } : {}),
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
        // Skip entries that no longer fit rather than stopping at the first
        // oversized one: a huge MCP description must not hide every smaller
        // match ranked after it. The first entry always renders so a match
        // never returns an empty listing; skipped entries stay visible in the
        // omitted count and remain retrievable through tools.describe.
        if (used + line.length > TOOLS_SEARCH_CHAR_BUDGET && shown > 0) continue;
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
      const tool = callable().find((t) => t.name === n);
      if (!tool) {
        throw new Error(
          `Unknown or unavailable code-mode tool: ${n}. Use tools.search() / tools.describe() first.`,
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
      if (r.isError) throw new Error(`${n} failed: ${r.content}`);
      return r.content;
    },
  };
}

function buildApi(
  ctx: ToolContext,
  getRegistry?: () => ToolRegistry,
  orchestration?: CodeModeOrchestration,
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
  // Resolve the runner eagerly here: buildApi runs at script-execution time,
  // long after session wiring completes, so absence of the runner truly means
  // the session has none — and the global then stays out of the sandbox rather
  // than existing only to throw.
  const orchestrationRunner = orchestration?.getRunner?.();
  if (orchestrationRunner) {
    api.agent = async (prompt: string, options?: Record<string, unknown>) => {
      if (typeof prompt !== "string" || prompt.trim().length === 0) {
        throw new Error("agent(prompt, options?) requires a non-empty prompt string");
      }
      // Whitelist the options the runner can honour — anything else errors
      // loudly instead of being silently ignored.
      const ALLOWED = new Set(["schema", "agent", "model", "retries"]);
      for (const key of Object.keys(options ?? {})) {
        if (!ALLOWED.has(key)) {
          throw new Error(`agent(): unsupported option "${key}" — supported: schema, agent, model, retries`);
        }
      }
      const runner = orchestrationRunner;
      const retriesRaw = options?.retries;
      const retries =
        typeof retriesRaw === "number" && Number.isFinite(retriesRaw)
          ? Math.max(0, Math.min(3, Math.floor(retriesRaw)))
          : 0;
      const schema = options?.schema as Record<string, unknown> | undefined;
      let lastError: unknown;
      for (let attempt = 0; attempt <= retries; attempt++) {
        try {
          const res = await runner.run({
            objective: prompt,
            cwd: ctx.cwd,
            ...(typeof options?.agent === "string" ? { agentType: options.agent } : {}),
            ...(typeof options?.model === "string" ? { model: options.model } : {}),
            ...(schema ? { outputSchema: schema } : {}),
            depth: (ctx.subagentDepth ?? 0) + 1,
          });
          if (!res.ok) throw new Error("sub-agent run finished without a usable result");
          if (!schema) return res.conclusion;
          // A schema-bound run returns its conclusion as a fenced JSON object —
          // scripts receive the parsed value, never the fence.
          const fence = /```json\s*([\s\S]*?)```/.exec(res.conclusion);
          const text = fence ? fence[1]! : res.conclusion;
          return JSON.parse(text.trim());
        } catch (err) {
          lastError = err;
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    };
  }
  if (orchestrationRunner) {
    const registry = createWorkerRegistry(() => orchestrationRunner);
    api.agents = {
      start: (options) => registry.start(options, ctx.cwd, (ctx.subagentDepth ?? 0) + 1),
      ask: (id, prompt, options) => registry.ask(id, prompt, options),
      close: (id) => registry.close(id),
    };
    api.closeWorkers = () => registry.closeAll();
  }
  // llm(): one bare model call. Available whenever the session carries a
  // config — effectively always — so presence is unconditional; failures
  // surface as ordinary script errors.
  api.llm = async (prompt: string, options?: Record<string, unknown>) => {
    if (typeof prompt !== "string" || prompt.trim().length === 0) {
      throw new Error("llm(prompt, options?) requires a non-empty prompt string");
    }
    const ALLOWED = new Set(["model"]);
    for (const key of Object.keys(options ?? {})) {
      if (!ALLOWED.has(key)) {
        throw new Error(`llm(): unsupported option "${key}" — supported: model`);
      }
    }
    const config = ctx.config;
    if (!config) throw new Error("llm(): no provider configuration in this context");
    // Default rides the cheap tier (smallModel when configured); an explicit
    // model override clears the small-model substitution so the override is
    // what actually gets called — one construction path either way.
    const modelOverride = typeof options?.model === "string" ? options.model : undefined;
    const effective = modelOverride
      ? { ...config, model: modelOverride, smallModel: undefined }
      : config;
    const provider = orchestration?.buildLlmProvider
      ? orchestration.buildLlmProvider(modelOverride)
      : buildSmallProvider(effective);
    const model = effective.smallModel ?? effective.model;
    if (!model) throw new Error("llm(): no model configured in this session");
    let text = "";
    let sawError: string | undefined;
    for await (const ev of provider.stream({
      model,
      messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    })) {
      if (ev.kind === "text_delta") text += ev.text;
      else if (ev.kind === "error") sawError = "message" in ev ? String((ev as { message?: unknown }).message) : "provider stream error";
    }
    if (sawError) throw new Error(sawError);
    if (!text.trim()) throw new Error("llm(): the model returned no text");
    return text;
  };
  // fetch(): raw HTTP for API composition, permissioned per host through the
  // same network tier as any direct api_request call — the leaf ride means
  // domain approval prompts fire exactly as they would on the wire.
  api.fetch = async (url: string, init?: Record<string, unknown>) => {
    if (typeof url !== "string" || url.length === 0) {
      throw new Error("fetch(url, init?) requires a URL string");
    }
    const ALLOWED = new Set(["method", "headers", "body", "timeout_ms"]);
    for (const key of Object.keys(init ?? {})) {
      if (!ALLOWED.has(key)) {
        throw new Error(`fetch(): unsupported init key "${key}" — supported: method, headers, body, timeout_ms`);
      }
    }
    const raw = await runHelper(ctx, {
      tool: "api_request",
      input: {
        url,
        ...(typeof init?.method === "string" ? { method: init.method } : {}),
        ...(init?.headers && typeof init.headers === "object" ? { headers: init.headers } : {}),
        ...(typeof init?.body === "string" ? { body: init.body } : {}),
        ...(typeof init?.timeout_ms === "number" ? { timeout_ms: init.timeout_ms } : {}),
      },
      leaf: apiRequestTool,
    });
    const envelope = JSON.parse(raw) as { status: number; ok?: boolean };
    envelope.ok = envelope.status >= 200 && envelope.status < 300;
    return envelope;
  };
  return api;
}




// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

const CODE_MODE_DESCRIPTION =
  "Run plain JavaScript (no TypeScript) in a sandbox with async helpers: " +
  "readFile(path), writeFile(path, content), editFile(path, oldStr, newStr), " +
  "bash(command, timeoutMs?), grep(pattern, path?), glob(pattern), ls(path?), " +
  "readArtifact(ref, startLine?, maxLines?), store(key, value) / load(key) " +
  "to keep JSON values across executions (store(key, undefined) deletes; " +
  "writes persist only when the script succeeds), exit() to finish early, " +
  "plus tools.search/describe/call " +
  "for deferred (off-wire) tools such as MCP: search(query?) and describe(name) " +
  "take a bare string or { query } / { name }; call(name, argsObject) invokes " +
  "with an args object matching the tool's input schema. " +
  "Nested helper calls use the same permission and hooks path as top-level tools; " +
  "OS sandbox/path guards still apply (agent mode only). " +
  "agent(prompt, { schema, agent, model, retries }?) spawns a one-shot sub-agent and resolves " +
  "with its result — parsed JSON when schema is given, text otherwise; use for parallel or " +
  "schema-checked work inside one script. " +
  "llm(prompt, { model }?) makes one bare model call — no tools, no history; cheap enough " +
  "to use whenever a script needs a judgment, a rewrite, or a classification mid-flow. " +
  "agents.start({ agent, model }?) opens a multi-turn worker that keeps its conversation " +
  "across ask() calls — use when one worker should implement, then fix what tests reveal; " +
  "ask(prompt, { schema }?) per turn, always close() in a finally. " +
  "fetch(url, { method, headers, body, timeout_ms }?) makes a raw HTTP request for API " +
  "composition — returns a plain envelope { ok, status, headers, bodyText | bodyBase64, " +
  "truncated, finalUrl }; JSON.parse(bodyText) for the dominant case. " +
  "Use for multi-step control flow; prefer dedicated tools for a single direct call. " +
  "Large output spills to an artifact — read slices with readArtifact " +
  "(not the top-level read_artifact tool).";

function assembleCodeModeResult(
  outcome: RunOutcome,
  codeHint: string,
  ctx: ToolContext,
): Promise<ToolResult> {
  const { result, stdoutLines, stderrLines, error } = outcome;
  // Channel framing: providers join adjacent text with a newline or nothing,
  // so bare concatenation of several channels is ambiguity by construction —
  // the model cannot tell where stdout ends and the return value begins.
  // stderr is diagnostic noise rather than script output, so it is framed
  // whenever present; stdout and the result are framed only when both are
  // populated, keeping the common single-channel output bare.
  const resultStr = formatValue(result);
  const primaryCount = (stdoutLines.length > 0 ? 1 : 0) + (resultStr ? 1 : 0);
  const parts: string[] = [];
  const pushPart = (s: string) => {
    if (parts.length > 0) parts.push("\n");
    parts.push(s);
  };
  if (stdoutLines.length > 0) {
    const body = stdoutLines.join("\n");
    pushPart(primaryCount > 1 ? `<stdout>\n${body}\n</stdout>` : body);
  }
  if (stderrLines.length > 0) {
    pushPart(`<stderr>\n${stderrLines.join("\n")}\n</stderr>`);
  }
  if (resultStr) {
    pushPart(primaryCount > 1 ? `<result>\n${resultStr}\n</result>` : resultStr);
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
/** Session-level orchestration capabilities for code_mode globals that need
 * more than tool dispatch: the sub-agent runner backing `agent()`. The getter
 * is lazy because registration order creates the tool before the runner is
 * wired — scripts only ever run after wiring completes. */
export interface CodeModeOrchestration {
  getRunner?: () => import("./task.js").SubagentRunner | undefined;
  /** Provider factory backing `llm()` — a seam so tests (and alternative
   * hosts) can substitute construction. Defaults to the session config's
   * cheap-tier provider when absent. */
  buildLlmProvider?: (modelOverride?: string) => import("../providers/types.js").ChatProvider;
}

export function makeCodeModeTool(
  getRegistry?: () => ToolRegistry,
  orchestration?: CodeModeOrchestration,
): ToolDef<typeof schema> {
  return {
    name: "code_mode",
    exposure: "direct",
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
      const api = buildApi(ctx, getRegistry, orchestration);
      const runtime = ctx.config?.codeMode?.runtime ?? "subprocess";
      const maxToolCalls = ctx.config?.codeMode?.maxToolCalls;
      // The script store is scoped to the owning session. Contexts without a
      // session id (bare unit-test harnesses) run with an empty store and
      // their writes drop — nothing to persist them against.
      const storeSnapshot = ctx.sessionId ? await readCodeModeStore(ctx.cwd, ctx.sessionId) : {};
      let outcome: RunOutcome;
      try {
        outcome =
          runtime === "vm"
            ? await runInVm(input.code, timeout, api, ctx.signal, storeSnapshot, maxToolCalls)
            : await runInSubprocess(input.code, timeout, api, ctx, storeSnapshot, maxToolCalls);
      } finally {
        // A finished or stopped script stops its workers: abort any in-flight
        // ask so sub-agents never outlive the execution that spawned them.
        await api.closeWorkers?.().catch(() => undefined);
      }
      if (outcome.error === undefined && outcome.storeWrites && ctx.sessionId) {
        await applyCodeModeStoreWrites(ctx.cwd, ctx.sessionId, outcome.storeWrites.set, outcome.storeWrites.delete);
      }
      return assembleCodeModeResult(outcome, input.code.slice(0, 80), ctx);
    },
  };
}

/** Default singleton (no registry → no `tools.*` deferred API). Prefer
 * {@link makeCodeModeTool} at session register time. */
export const codeModeTool: ToolDef<typeof schema> = makeCodeModeTool();

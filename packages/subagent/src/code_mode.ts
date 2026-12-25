// code_mode: run model-generated plain JavaScript (no transpile, so TS-only
// syntax fails) against a curated tool API (readFile/writeFile/editFile/bash/
// grep/glob/ls/readArtifact). Nested helper calls use the same permission +
// hooks path as the agent loop (via ToolContext.callDeferredTool →
// executeLeafTool). OS sandbox and path guards still apply. Execute-tier /
// agent-mode only.

import { z } from "zod";
import type { ContentBlock } from "@codepilot/contracts/blocks.js";
import type { ToolDef, ToolContext, ToolRegistry, ToolResult } from "@codepilot/toolkernel/types.js";
import { zodToJsonSchema } from "@codepilot/toolkernel/types.js";
import { spillHeadTail } from "@codepilot/toolkernel/spill.js";
import { readFileTool } from "@codepilot/tools/read_file.js";
import { writeFileTool } from "@codepilot/tools/write_file.js";
import { editFileTool } from "@codepilot/tools/edit_file.js";
import { bashTool } from "@codepilot/tools/bash.js";
import { grepTool } from "@codepilot/tools/grep.js";
import { globTool } from "@codepilot/tools/glob.js";
import { lsTool } from "@codepilot/tools/ls.js";
import { readArtifactTool } from "@codepilot/tools/read_artifact.js";
import { isCodeModeCallableTool, isDeferredWireTool } from "@codepilot/toolkernel/wirePolicy.js";
import { filterToolsByMode } from "@codepilot/toolkernel/modes.js";
import { runInVm, runInSubprocess, type CodeModeApi, type RunOutcome } from "@codepilot/tools/codeModeRuntime.js";
import { readCodeModeStore, applyCodeModeStoreWrites } from "@codepilot/tools/codeModeStore.js";
import { prepareCall } from "@codepilot/providers/sessionProviders.js";
import { createWorkerRegistry } from "./codeModeWorkers.js";
import { DEFAULT_SUBAGENT_MAX_DEPTH, delegationDepthRefusal } from "./subagentPrimitives.js";
import { apiRequestTool } from "@codepilot/tools/api_request.js";
import { rankToolSearchDocuments } from "@codepilot/tools/toolSearch.js";
import { imageGenTool } from "@codepilot/tools/image_gen.js";
import { FILE_MUTATION_TOOLS, type FileWriteManifestEntry } from "@codepilot/contracts/fileWrites.js";
import { videoGenTool } from "@codepilot/tools/video_gen.js";

/** Cap on `tools.search` output so huge MCP catalogs can't flood the turn. */
const TOOLS_SEARCH_CHAR_BUDGET = 4000;

/** Cap on one query's direct-wire activations. A broad query can match a
 * large catalog; without a bound discovery would recreate the schema explosion
 * the deferred wire exists to prevent. */
const TOOLS_SEARCH_ACTIVATION_LIMIT = 8;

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
 * Account a nested invocation in the per-run write manifest. Only successful
 * executions of file-mutating tools are entries — a failed write changed
 * nothing, and read/execute tools do not belong in a write ledger. The input
 * is shallow-copied: mutation-tool inputs are flat string-keyed objects, and
 * the copy keeps a script that mutates its argument object after the call
 * from rewriting the accounting record.
 */
function recordWrite(
  written: FileWriteManifestEntry[] | undefined,
  tool: string,
  input: unknown,
  r: ToolResult,
): void {
  if (!written || r.isError || !FILE_MUTATION_TOOLS.has(tool)) return;
  const snapshot =
    input && typeof input === "object" && !Array.isArray(input)
      ? { ...(input as Record<string, unknown>) }
      : input;
  written.push({ tool, input: snapshot });
}

/** Result blocks the agent loop turns into session events. A nested call has
 * no transcript row of its own, so these must travel out on the container's
 * result — otherwise the tool reports success while the session never acts. */
const CONTROL_BLOCK_TYPES = new Set(["plan", "goal_request", "goal_status", "mode_request"]);

function recordControlBlocks(control: ContentBlock[] | undefined, r: ToolResult): void {
  if (!control || r.isError || !r.blocks) return;
  for (const block of r.blocks) {
    if (block.type !== "text") continue;
    try {
      const type = (JSON.parse(block.text) as { type?: unknown } | null)?.type;
      if (typeof type === "string" && CONTROL_BLOCK_TYPES.has(type)) control.push(block);
    } catch {
      // Prose block: nothing for the loop to act on.
    }
  }
}

/**
 * Run a curated helper through the nested leaf path when available.
 * The agent loop always wires `callDeferredTool` (permission + hooks) — that is
 * what makes `container: true` on the tool sound. Without it (minimal /
 * unit-test contexts), execute the leaf directly after a mode check; the leaf's
 * own sandbox/path guards still apply.
 */
async function runHelper(
  ctx: ToolContext,
  spec: HelperSpec,
  written?: FileWriteManifestEntry[],
): Promise<string> {
  if (ctx.callDeferredTool) {
    const r = await ctx.callDeferredTool(spec.tool, spec.input);
    recordWrite(written, spec.tool, spec.input, r);
    return helperResultOrThrow(spec.tool, r);
  }
  const mode = ctx.agentMode ?? "agent";
  if (filterToolsByMode([spec.leaf], mode).length === 0) {
    throw new Error(`tool ${spec.tool} is not allowed in ${mode} mode`);
  }
  const r = await spec.leaf.execute(spec.input as never, ctx);
  recordWrite(written, spec.tool, spec.input, r);
  return helperResultOrThrow(spec.tool, r);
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

/**
 * Latent capabilities: built-in tools the product HAS but this session does
 * not, because their endpoint is not configured. The deferred-tool surface
 * only ever lists registered tools, so without this catalog a model searching
 * for "generate image" concludes the capability does not exist and improvises
 * — the 2026-12-10 incident had it reading ~/.codepilot/config.json for keys
 * and hand-rolling API calls. The sanctioned answer instead: the capability
 * exists, it is not enabled, the user must configure it. Entries surface in
 * tools.search when the query matches, are describable (schema included, so
 * curiosity terminates inside the sanctioned channel), and tools.call refuses
 * them with the same enablement guidance.
 */
const LATENT_CAPABILITIES: ReadonlyArray<{
  name: string;
  /** Real tool description — ranking fodder, same as a registered tool. */
  description: string;
  /** One-line capability summary for display. */
  summary: string;
  /** What the model should tell the user about enabling it. */
  enablement: string;
  /** Input schema source for tools.describe. */
  tool: ToolDef;
}> = [
  {
    name: "image_gen",
    description: imageGenTool.description,
    summary: "generate or edit images from a text prompt",
    enablement:
      "image generation EXISTS in this product but is not enabled in this session: " +
      "the user must configure an image endpoint in Settings (config.imageGen — baseURL + apiKey, " +
      "optionally a model). Tell the user this and ask them to configure it. " +
      "Do NOT improvise: never read keys out of config files and never hand-roll raw API calls as a substitute.",
    tool: imageGenTool,
  },
  {
    name: "video_gen",
    description: videoGenTool.description,
    summary: "generate videos from a text prompt",
    enablement:
      "video generation EXISTS in this product but is not enabled in this session: " +
      "the user must configure a video endpoint in Settings (config.videoGen — baseURL + apiKey). " +
      "Tell the user this and ask them to configure it. " +
      "Do NOT improvise: never read keys out of config files and never hand-roll raw API calls as a substitute.",
    tool: videoGenTool,
  },
];

/** Latent capabilities absent from the live registry right now. A capability
 * whose endpoint IS configured is registered (hot-synced at prompt time) and
 * therefore never double-listed here. */
function latentUnregistered(getRegistry: () => ToolRegistry) {
  const registry = getRegistry();
  return LATENT_CAPABILITIES.filter((c) => registry.get(c.name) === undefined);
}

function buildDeferredToolsApi(
  ctx: ToolContext,
  getRegistry: () => ToolRegistry,
  written?: FileWriteManifestEntry[],
  control?: ContentBlock[],
): NonNullable<CodeModeApi["tools"]> {
  const deferred = () => getRegistry().all().filter(isDeferredWireTool);
  const callable = () => getRegistry().all().filter(isCodeModeCallableTool);

  return {
    async search(query?: string | { query?: string }) {
      const q = namedStringArg(query, "query", "tools.search(query?)");
      const tools = deferred();
      // Latent (present-in-product, not-enabled-here) capabilities matching
      // the same query — ranked with the same BM25 so discovery quality is
      // identical to what a registered tool would have produced.
      const latent = latentUnregistered(getRegistry);
      const latentRanked = rankToolSearchDocuments(
        latent.map((c) => ({ name: c.name, description: c.description })),
        q,
      );
      const latentSection = (() => {
        if (latentRanked.length === 0) return "";
        const lines = latentRanked.map(
          (hit) => {
            const c = latent.find((x) => x.name === hit.name)!;
            return `- ${c.name} (NOT ENABLED): ${c.summary}. ${c.enablement}`;
          },
        );
        return (
          `\n\nCapabilities that exist but are NOT enabled in this session ` +
          `(${latentRanked.length}):\n${lines.join("\n")}`
        );
      })();
      if (tools.length === 0) {
        return latentSection
          ? `No deferred tools are available.${latentSection}`
          : "No deferred tools are available.";
      }
      const ranked = rankToolSearchDocuments(
        tools.map((t) => ({
          name: t.name,
          description: t.description.replace(/^\[mcp:[^\]]+\]\s*/, ""),
          ...(t.mcpMeta?.server ? { namespace: t.mcpMeta.server } : {}),
        })),
        q,
      );
      if (ranked.length === 0) {
        return (
          `No deferred tools match "${q}". Omit the query to list all.` +
          latentSection
        );
      }
      // Queryless inventory is informational only; a positive query is the
      // model's explicit selection signal. Activation is capped and mediated
      // by the host, which filters trust-strict entries such as plugin tools.
      const activated = q && ctx.activateDiscoveredTools
        ? await ctx.activateDiscoveredTools(
            ranked.slice(0, TOOLS_SEARCH_ACTIVATION_LIMIT).map((t) => t.name),
          )
        : [];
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
      const activationSection = activated.length > 0
        ? `\n\nActivated for direct calls from the next model call (${activated.length}): ${activated.join(", ")}`
        : "";
      return `${header}\n${out.join("\n")}${footer}${activationSection}${latentSection}`;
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
        // A latent capability is describable even while unenabled: the model
        // learns the real schema plus exactly why it cannot call it yet, so
        // curiosity terminates here instead of escalating into improvisation.
        const latent = latentUnregistered(getRegistry).find((c) => c.name === n);
        if (latent) {
          const raw = zodToJsonSchema(latent.tool.inputSchema);
          return (
            `${latent.name} (NOT ENABLED)\n${latent.description}\n\n` +
            `${latent.enablement}\n\nInput schema (JSON):\n` +
            "```json\n" +
            JSON.stringify(raw, null, 2) +
            "\n```"
          );
        }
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
        const latent = latentUnregistered(getRegistry).find((c) => c.name === n);
        if (latent) {
          throw new Error(`${n} is not enabled in this session. ${latent.enablement}`);
        }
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
      recordWrite(written, n, args ?? {}, r);
      recordControlBlocks(control, r);
      if (r.isError) throw new Error(`${n} failed: ${r.content}`);
      return r.content;
    },
  };
}

function buildApi(
  ctx: ToolContext,
  getRegistry?: () => ToolRegistry,
  orchestration?: CodeModeOrchestration,
  written?: FileWriteManifestEntry[],
  control?: ContentBlock[],
): CodeModeApi {
  const run = (spec: HelperSpec): Promise<string> => runHelper(ctx, spec, written);
  const api: CodeModeApi = {
    async readFile(path: string) {
      return run({
        tool: "read_file",
        input: { path },
        leaf: readFileTool,
      });
    },
    async writeFile(path: string, content: string) {
      return run({
        tool: "write_file",
        input: { path, content },
        leaf: writeFileTool,
      });
    },
    async editFile(path: string, oldStr: string, newStr: string) {
      return run({
        tool: "edit_file",
        input: { path, search: oldStr, replace: newStr },
        leaf: editFileTool,
      });
    },
    async bash(command: string, bashTimeout?: number) {
      return run({
        tool: "bash",
        input: {
          command,
          ...(bashTimeout !== undefined ? { timeout: bashTimeout } : {}),
        },
        leaf: bashTool,
      });
    },
    async grep(pattern: string, path?: string) {
      return run({
        tool: "grep",
        input: { pattern, ...(path !== undefined ? { cwd: path } : {}) },
        leaf: grepTool,
      });
    },
    async glob(pattern: string) {
      return run({
        tool: "glob",
        input: { pattern },
        leaf: globTool,
      });
    },
    async ls(path?: string) {
      return run({
        tool: "ls",
        input: path !== undefined ? { path } : {},
        leaf: lsTool,
      });
    },
    // Expose artifact slicing inside code_mode so scripts can inspect spilled
    // outputs directly instead of failing on the top-level `read_artifact` name.
    async readArtifact(ref: string, startLine?: number, maxLines?: number) {
      return run({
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
    api.tools = buildDeferredToolsApi(ctx, getRegistry, written, control);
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
      // Same fork-bomb brake as `task`/`harness_bridge`: without it a script at
      // max depth still delegates one level deeper, and every generation of
      // overshoot compounds. The refusal throws before the first attempt so
      // retries never amplify a refused delegation.
      const depthRefusal = delegationDepthRefusal(
        ctx.subagentDepth ?? 0,
        ctx.config?.subagentMaxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH,
        "code_mode run",
      );
      if (depthRefusal) throw new Error(depthRefusal);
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
      start: (options) => {
        const refusal = delegationDepthRefusal(
          ctx.subagentDepth ?? 0,
          ctx.config?.subagentMaxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH,
          "code_mode agents.start",
        );
        if (refusal) return Promise.reject(new Error(refusal));
        return registry.start(options, ctx.cwd, (ctx.subagentDepth ?? 0) + 1);
      },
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
      : prepareCall(effective, "small").adapter;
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
    const raw = await run({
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

/**
 * The first sentence states the execution-isolation truth. When the session
 * OS sandbox is OFF the script runs with the full authority of the user
 * account — claiming "a sandbox" would misinform the model about how careful
 * the script must be, and every UI surface that renders the description
 * would repeat the lie (risk-semantics honesty).
 */
function codeModeDescription(sandboxActive: boolean): string {
  const isolation = sandboxActive
    ? "in a sandbox"
    : "WITHOUT OS sandbox isolation (this session's sandbox is off — the script executes with the full authority of the user account; treat every side effect as irreversible)";
  return (
    `Run plain JavaScript (no TypeScript) ${isolation} with async helpers: ` +
    "readFile(path), writeFile(path, content), editFile(path, oldStr, newStr), " +
  "bash(command, timeoutMs?), grep(pattern, path?), glob(pattern), ls(path?), " +
  "readArtifact(ref, startLine?, maxLines?), store(key, value) / load(key) " +
  "to keep JSON values across executions (store(key, undefined) deletes; " +
  "writes persist only when the script succeeds), exit() to finish early, " +
  "plus tools.search/describe/call " +
  "for deferred (off-wire) tools such as MCP: search(query?) and describe(name) " +
  "take a bare string or { query } / { name }; a positive search query activates " +
  "up to 8 eligible matches as direct tools from the next model call, while an " +
  "omitted query only lists; call(name, argsObject) invokes with an args object " +
  "matching the tool's input schema. " +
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
  "(not the top-level read_artifact tool)."
  );
}

function assembleCodeModeResult(
  outcome: RunOutcome,
  codeHint: string,
  ctx: ToolContext,
  filesWritten?: FileWriteManifestEntry[],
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
    structuredContent: {
      result,
      stdout: stdoutLines,
      stderr: stderrLines,
      ...(error !== undefined ? { error } : {}),
      ...(filesWritten && filesWritten.length > 0 ? { filesWritten } : {}),
    },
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
interface CodeModeOrchestration {
  getRunner?: () => import("./task.js").SubagentRunner | undefined;
  /** Provider factory backing `llm()` — a seam so tests (and alternative
   * hosts) can substitute construction. Defaults to the session config's
   * cheap-tier provider when absent. */
  buildLlmProvider?: (modelOverride?: string) => import("@codepilot/contracts/chatProvider.js").ChatProvider;
}

const outputSchema = z.object({
  result: z.unknown().optional(),
  stdout: z.array(z.string()),
  stderr: z.array(z.string()),
  error: z.string().optional(),
  // Write accounting for the nested channel: every successful file-mutating
  // helper / tools.call invocation, in execution order, in the same
  // `{tool, input}` shape a top-level tool_call event carries.
  filesWritten: z
    .array(z.object({ tool: z.string(), input: z.unknown() }))
    .optional(),
});

export function makeCodeModeTool(
  getRegistry?: () => ToolRegistry,
  orchestration?: CodeModeOrchestration & { sandboxActive?: boolean },
): ToolDef<typeof schema> {
  return {
    name: "code_mode",
    outputSchema,
    exposure: "direct",
    // Risk-semantics honesty: the isolation claim reflects the session's
    // actual sandbox state. Default true — the conservative claim is the
    // sandboxed one; a host that knows the sandbox is off passes false.
    description: codeModeDescription(orchestration?.sandboxActive !== false),
    inputSchema: schema,
    permission: "execute",
    permissionDomain: { kind: "content" },
    replay: "never",
    // The vm race is input-bounded (default/max enforced in the schema); the
    // margin covers subprocess spawn and store snapshotting.
    timeoutMs: (input) =>
      Math.min(input.timeout_ms ?? DEFAULT_TIMEOUT, MAX_TIMEOUT) + 30_000,
  interrupt: { behavior: "cancel", termination: "terminating", graceMs: 2_000 },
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
      // Per-run write accounting: nested write/edit executions land here in
      // execution order and travel with the result's structuredContent, so the
      // compaction ledger and client change lists can see files written
      // through this nested channel. Writes survive in the manifest even when
      // the script itself errors afterwards — they happened either way.
      const filesWritten: FileWriteManifestEntry[] = [];
      const controlBlocks: ContentBlock[] = [];
      const api = buildApi(ctx, getRegistry, orchestration, filesWritten, controlBlocks);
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
      if (outcome.error === undefined && ctx.sessionId) {
        // Unconditional commit: the causal store counts every successful
        // execution, writing or not — fork reconstruction aligns write
        // ordinals with the count of executions visible in the transcript.
        await applyCodeModeStoreWrites(
          ctx.cwd,
          ctx.sessionId,
          outcome.storeWrites?.set ?? {},
          outcome.storeWrites?.delete ?? [],
        );
      }
      const assembled = await assembleCodeModeResult(outcome, input.code.slice(0, 80), ctx, filesWritten);
      return controlBlocks.length > 0 ? { ...assembled, blocks: controlBlocks } : assembled;
    },
  };
}

/** Default singleton (no registry → no `tools.*` deferred API). Prefer
 * {@link makeCodeModeTool} at session register time. */
export const codeModeTool: ToolDef<typeof schema> = makeCodeModeTool();

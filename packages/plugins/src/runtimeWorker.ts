// Worker-process entry for isolated plugin runtimes. Loaded as a plain node
// script (never bundled into the host binary): reads the module path from
// argv, imports it, and serves prompt/cancel/state over process IPC. Everything
// the runtime needs from the host crosses back as RPC — the worker never holds
// a live host object.

import { pathToFileURL } from "node:url";

// `.ts` import specifiers: node>=23 strip-types mode resolves them directly in
// source checkouts, `rewriteRelativeImportExtensions` rewrites them to `.js`
// in the dist emit, and esbuild resolves them statically for the bundled
// artifact — one mechanism serving all three execution modes.
import { buildDepsFacade, facadeToWire, type WireDeps } from "./runtimeIpc.ts";
import { redactSecrets } from "@codepilot/trust/redact.js";

interface RpcRequest {
  id: number;
  op: string;
  [k: string]: unknown;
}

const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let nextId = 1;

function send(msg: Record<string, unknown>): void {
  if (process.send) process.send(msg);
}

/** Call a host capability (toolkit function or deps callback). */
function callHost(op: string, payload: Record<string, unknown>): Promise<unknown> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ kind: "call", id, op, ...payload });
  });
}

async function callFn(name: string, args: unknown[]): Promise<unknown> {
  return callHost("depsFn", { name, args });
}

let runtime: {
  prompt?: (input: unknown, deps: Record<string, unknown>) => Promise<unknown>;
  stream?: (input: unknown, deps: Record<string, unknown>) => AsyncIterable<unknown>;
  cancel?: () => void;
  state?: () => unknown;
} | null = null;

const localTools = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown>>();
let contextTransformImpl: ((view: unknown) => unknown) | null = null;
let eventSinkImpl: { write: (line: unknown) => unknown } | null = null;

// The plugin's resolved userConfig, captured from the load message and
// frozen: the worker may read but never mutate the operator's settings.
let userConfigValues: Readonly<Record<string, string | number | boolean>> = Object.freeze({});

// Panel interaction handlers. They never cross IPC — the host side of the UI
// channel only ever sees declarative frames and events, so handler state
// (which is arbitrary plugin code) stays inside the worker where it belongs.
const panelHandlers = new Map<string, (event: unknown) => void>();

function makeToolkit() {
  return {
    version: 5 as const,
    ui: {
      render: async (
        frame: unknown,
        opts?: { onEvent?: (event: unknown) => void },
      ): Promise<string | null> => {
        const panelId =
          frame && typeof frame === "object" && typeof (frame as { panelId?: unknown }).panelId === "string"
            ? (frame as { panelId: string }).panelId
            : undefined;
        const refusal = (await callHost("uiRender", { frame })) as string | null;
        if (refusal === null && panelId && typeof opts?.onEvent === "function") {
          panelHandlers.set(panelId, opts.onEvent);
        } else if (refusal === null && panelId) {
          panelHandlers.delete(panelId);
        }
        return refusal;
      },
      update: async (panelId: string, root: unknown): Promise<string | null> =>
        (await callHost("uiUpdate", { panelId, root })) as string | null,
      unrender: async (panelId: string): Promise<void> => {
        panelHandlers.delete(panelId);
        await callHost("uiUnrender", { panelId });
      },
    },
    getUserConfig: () => userConfigValues,
    registerTool: (def: Record<string, unknown>) => {
      if (typeof def.execute === "function" && typeof def.name === "string") {
        localTools.set(def.name, def.execute as never);
      }
      void callHost("registerTool", { def: { ...def, execute: undefined } }).catch(() => {});
    },
    setContextTransform: (transform: unknown) => {
      if (typeof transform === "function") {
        contextTransformImpl = transform as (view: unknown) => unknown;
      }
      void callHost("setContextTransform", {}).catch(() => {});
    },
    registerEventSink: (sink: unknown) => {
      if (sink && typeof (sink as { write?: unknown }).write === "function") {
        eventSinkImpl = sink as { write: (line: unknown) => unknown };
      }
      void callHost("registerEventSink", {}).catch(() => {});
    },
    runDefault: (input: unknown, deps: Record<string, unknown>) =>
      callHost("runDefault", { input, deps: facadeToWire(deps) }),
    runTool: (call: unknown, deps: Record<string, unknown>, emit: unknown, mode: unknown) =>
      callHost("runTool", { call, deps: facadeToWire(deps), mode }),
    redactToolOutput: (content: unknown) => (typeof content === "string" ? redactSecrets(content) : content),
  };
}

/** Pick ToolDef-shaped values out of a tool module's exports: the default
 * export, a `tool`/`tools` export, or any export value carrying the ToolDef
 * shape. Shape-checking is structural (name/description/parameters/execute);
 * deep wire validation happens host-side at registration. */
function collectToolDefs(mod: Record<string, unknown>): unknown[] {
  const out: unknown[] = [];
  const isToolDefShape = (v: unknown): boolean => {
    if (!v || typeof v !== "object") return false;
    const o = v as Record<string, unknown>;
    return (
      typeof o.name === "string" &&
      typeof o.description === "string" &&
      typeof o.execute === "function"
    );
  };
  const push = (v: unknown): void => {
    if (isToolDefShape(v)) out.push(v);
    else if (Array.isArray(v)) for (const item of v) if (isToolDefShape(item)) out.push(item);
  };
  push(mod.default);
  push(mod.tool);
  push(mod.tools);
  if (out.length === 0) {
    for (const [key, value] of Object.entries(mod)) {
      if (key === "default" || key === "tool" || key === "tools") continue;
      push(value);
    }
  }
  return out;
}

async function handle(req: RpcRequest): Promise<void> {
  try {
    if (req.op === "load") {
      if (req.userConfig && typeof req.userConfig === "object") {
        userConfigValues = Object.freeze({ ...(req.userConfig as Record<string, string | number | boolean>) });
      }
      const mod = (await import(pathToFileURL(req.modulePath as string).href)) as Record<string, unknown>;
      const factory = (mod.default ?? mod.factory ?? mod.runtimeFactory) as {
        name?: string;
        create: (deps: { toolkit: ReturnType<typeof makeToolkit> }) => unknown;
      };
      if (!factory || typeof factory.create !== "function") {
        throw new Error("no runtime factory export");
      }
      runtime = factory.create({ toolkit: makeToolkit() }) as never;
      // Declarative tool contribution (manifest `contributes.tools`): each
      // declared module is imported here — inside the worker, so execution
      // stays in the same isolation context as the runtime — and its ToolDef
      // exports register through the same capability-enforced channel a
      // programmatic registerTool would use. A declared module yielding no
      // valid tool is a load error: the declaration is a contract, and a
      // mismatch is exactly what the host surfaces as toolsPartial.
      const toolPaths = Array.isArray(req.toolModulePaths) ? (req.toolModulePaths as string[]) : [];
      for (const toolPath of toolPaths) {
        const toolMod = (await import(pathToFileURL(toolPath).href)) as Record<string, unknown>;
        const exported = collectToolDefs(toolMod);
        if (exported.length === 0) {
          throw new Error(
            `declared tool module ${toolPath} exports no valid tool definitions ` +
              `(expected a ToolDef-shaped export: { name, description, parameters, execute })`,
          );
        }
        const toolkit = makeToolkit();
        for (const def of exported) {
          toolkit.registerTool(def as never);
        }
      }
      send({ kind: "result", id: req.id, ok: true, value: null });
      return;
    }
    if (!runtime) throw new Error("runtime not loaded");
    if (req.op === "prompt") {
      const ac = new AbortController();
      const deps = buildDepsFacade(req.deps as WireDeps, callFn, req.hasSignal ? ac.signal : undefined);
      const value = await runtime.prompt!(req.input, deps);
      send({ kind: "result", id: req.id, ok: true, value });
      return;
    }
    if (req.op === "transform") {
      if (!contextTransformImpl) throw new Error("no transform installed");
      const value = await contextTransformImpl(req.view);
      send({ kind: "result", id: req.id, ok: true, value });
      return;
    }
    if (req.op === "sinkEvent") {
      if (eventSinkImpl) await eventSinkImpl.write(req.line);
      send({ kind: "result", id: req.id, ok: true, value: null });
      return;
    }
    if (req.op === "uiEvent") {
      const handler = panelHandlers.get(req.panelId as string);
      if (handler) {
        try {
          await handler(req.event);
        } catch (err) {
          process.stderr.write(`[plugin-worker] ui event handler error: ${(err as Error).message}
`);
        }
      }
      send({ kind: "result", id: req.id, ok: true, value: null });
      return;
    }
    if (req.op === "toolExec") {
      const exec = localTools.get(req.name as string);
      if (!exec) throw new Error(`unknown tool ${req.name as string}`);
      const value = await exec(req.input, { cwd: req.cwd, signal: undefined });
      send({ kind: "result", id: req.id, ok: true, value });
      return;
    }
    if (req.op === "stream") {
      if (typeof runtime.stream !== "function") throw new Error("runtime has no stream()");
      const ac = new AbortController();
      const deps = buildDepsFacade(req.deps as WireDeps, callFn, req.hasSignal ? ac.signal : undefined);
      let ret: unknown;
      for await (const event of runtime.stream(req.input, deps)) {
        send({ kind: "streamEvent", opId: req.id, event });
      }
      ret = null;
      send({ kind: "result", id: req.id, ok: true, value: ret });
      return;
    }
    if (req.op === "cancel") {
      runtime.cancel?.();
      send({ kind: "result", id: req.id, ok: true, value: null });
      return;
    }
    if (req.op === "state") {
      send({ kind: "result", id: req.id, ok: true, value: runtime.state?.() ?? "idle" });
      return;
    }
    throw new Error(`unknown op ${req.op}`);
  } catch (err) {
    send({ kind: "result", id: req.id, ok: false, error: (err as Error).message });
  }
}

process.on("message", (msg) => {
  const m = msg as Record<string, unknown>;
  if (m.kind === "result") {
    const p = pending.get(m.id as number);
    if (!p) return;
    pending.delete(m.id as number);
    if (m.ok) p.resolve(m.value);
    else p.reject(new Error(m.error as string));
    return;
  }
  if (m.kind === "op") void handle(m as never);
});

send({ kind: "ready" });

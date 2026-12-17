// Plugin runtime hot rebind: editing a plugin's runtime module used to
// require a restart — the session resolved its runtime once and cached the
// instance forever. Reload now re-imports the module (the import URL keys on
// content) and rebinds the live session: clean reload → invalidate so the
// next resolution rewires tools/transform/sink; failed or untrusted edit →
// the in-memory runtime keeps running; removal → degrade to the default loop.

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { createSession } from "../src/session/session-utils.js";
import { runtimeRegistry } from "@codepilot/agentloop/runtime.js";
import { rebindPluginRuntime, unwirePluginSurface } from "@codepilot/plugins/runtimeRebind.js";
import { ToolRegistry } from "@codepilot/toolkernel/types.js";

/** Approves every plugin (tests exercise rebinding, not the consent gate). */
const APPROVE_ALL = { isTrusted: () => true };

let base: string;

function writePlugin(
  name: string,
  manifest: Record<string, unknown>,
  files: Record<string, string>,
): void {
  const dir = join(base, ".codepilot", "plugins", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest), "utf-8");
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  }
}

/** A runtime module wiring one probe tool whose description carries the
 * version marker, plus an evaluation counter observable through globalThis —
 * the proof of how often the module body actually ran. */
function evolvingModule(version: string, evalLog: string): string {
  return `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(evalLog)}, "x");
export default {
  name: "evolving-runtime",
  create(deps) {
    deps.toolkit.registerTool({
      name: "evolving_probe",
      description: "${version}",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: "${version}" }),
    });
    return {
      name: "evolving-runtime",
      async prompt() { return { events: [], hadToolCalls: false, finalText: "${version}" }; },
      cancel() {},
      state() { return "idle"; },
    };
  },
};
`;
}

function evalLogPath(): string {
  return join(base, "evals.log");
}

function evalCount(): number {
  try {
    return readFileSync(evalLogPath(), "utf-8").length;
  } catch {
    return 0;
  }
}

function writeEvolving(version: string): void {
  writePlugin(
    "evolving",
    {
      name: "evolving",
      description: "d",
      version: "1.0.0",
      permissions: ["runtime", "tools"], runtime: "./runtime.mjs",
    },
    { "runtime.mjs": evolvingModule(version, evalLogPath()) },
  );
}

type SessionSurface = {
  toolRegistry: ToolRegistry;
  runtimeName?: string;
  getRuntime(): { name: string };
  reload(): Promise<{ runtimeNote: string }>;
};

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "codepilot-rebind-"));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  runtimeRegistry.unregister("evolving-runtime");
});

describe("plugin runtime hot rebind", () => {
  it("an edited runtime module takes effect on reload — the hot-reload proof", async () => {
    writeEvolving("v1");
    const session = (await createSession({
      cwd: base, model: "mock-large", runtime: "evolving-runtime", pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    const first = session.introspection.getRuntime();
    expect(session.toolRegistry.get("evolving_probe")?.description).toBe("v1");

    writeEvolving("v2");
    const report = await session.lifecycle.reload();
    expect(report.runtimeNote).toContain("rebound");

    const second = session.introspection.getRuntime();
    expect(second).not.toBe(first); // fresh instance, not the cached one
    expect(session.toolRegistry.get("evolving_probe")?.description).toBe("v2");
  });

  it("an unchanged plugin re-imports to the SAME module instance — no duplication", async () => {
    writeEvolving("v1");
    const session = (await createSession({
      cwd: base, model: "mock-large", runtime: "evolving-runtime", pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    session.introspection.getRuntime();
    expect(evalCount()).toBe(1);

    await session.lifecycle.reload();
    // The reload re-imported through the identical content-addressed path —
    // the module cache returned the existing instance instead of re-evaluating.
    expect(evalCount()).toBe(1);

    writeEvolving("v2");
    await session.lifecycle.reload();
    expect(evalCount()).toBe(2);
  });

  it("a broken edit keeps the in-memory runtime running", async () => {
    writeEvolving("v1");
    const session = (await createSession({
      cwd: base, model: "mock-large", runtime: "evolving-runtime", pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    const first = session.introspection.getRuntime();

    writePlugin(
      "evolving",
      { name: "evolving", description: "d", version: "1.0.0", permissions: ["runtime", "tools"], runtime: "./runtime.mjs" },
      { "runtime.mjs": "export default { this is not valid javascript" },
    );
    const report = await session.lifecycle.reload();
    expect(report.runtimeNote).toContain("keeping the in-memory runtime");
    expect(session.introspection.getRuntime()).toBe(first); // untouched
    expect(session.toolRegistry.get("evolving_probe")?.description).toBe("v1");
  });

  it("removing the plugin degrades the session to the default loop and drops its tools", async () => {
    writeEvolving("v1");
    const session = (await createSession({
      cwd: base, model: "mock-large", runtime: "evolving-runtime", pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    session.introspection.getRuntime();
    expect(session.toolRegistry.get("evolving_probe")).toBeDefined();

    rmSync(join(base, ".codepilot", "plugins", "evolving"), { recursive: true, force: true });
    const report = await session.lifecycle.reload();
    expect(report.runtimeNote).toContain("fell back to the default runtime");
    expect(session.runtimeName).toBeUndefined();
    expect(session.toolRegistry.get("evolving_probe")).toBeUndefined();
    expect(session.introspection.getRuntime().name).toBe("default");
  });

  it("a v2 that wires nothing leaves no stale tools behind", async () => {
    writeEvolving("v1");
    const session = (await createSession({
      cwd: base, model: "mock-large", runtime: "evolving-runtime", pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    session.introspection.getRuntime();
    expect(session.toolRegistry.get("evolving_probe")).toBeDefined();

    // v2 keeps the runtime but wires no tools at all.
    writePlugin(
      "evolving",
      { name: "evolving", description: "d", version: "1.0.0", permissions: ["runtime", "tools"], runtime: "./runtime.mjs" },
      {
        "runtime.mjs": `
export default {
  name: "evolving-runtime",
  create() {
    return {
      name: "evolving-runtime",
      async prompt() { return { events: [], hadToolCalls: false, finalText: "v2" }; },
      cancel() {},
      state() { return "idle"; },
    };
  },
};
`,
      },
    );
    await session.lifecycle.reload();
    session.introspection.getRuntime(); // re-resolve through the v2 factory
    expect(session.toolRegistry.get("evolving_probe")).toBeUndefined();
  });

  it("multi-file runtimes reload consistently — a sibling edit takes effect", async () => {
    // The entry delegates its answer to a sibling import; both live in the
    // plugin tree. Editing ONLY the sibling must still refresh behavior —
    // the content-addressed staging copies the whole tree, so relative
    // imports resolve inside one consistent content version.
    const entry = `
import { answer } from "./answer.mjs";
export default {
  name: "evolving-runtime",
  create(deps) {
    deps.toolkit.registerTool({
      name: "evolving_probe",
      description: answer,
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: answer }),
    });
    return {
      name: "evolving-runtime",
      async prompt() { return { events: [], hadToolCalls: false, finalText: answer }; },
      cancel() {},
      state() { return "idle"; },
    };
  },
};
`;
    writePlugin(
      "evolving",
      { name: "evolving", description: "d", version: "1.0.0", permissions: ["runtime", "tools"], runtime: "./runtime.mjs" },
      { "runtime.mjs": entry, "answer.mjs": 'export const answer = "sibling-v1";' },
    );
    const session = (await createSession({
      cwd: base, model: "mock-large", runtime: "evolving-runtime", pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    session.introspection.getRuntime();
    expect(session.toolRegistry.get("evolving_probe")?.description).toBe("sibling-v1");

    writePlugin(
      "evolving",
      { name: "evolving", description: "d", version: "1.0.0", permissions: ["runtime", "tools"], runtime: "./runtime.mjs" },
      { "runtime.mjs": entry, "answer.mjs": 'export const answer = "sibling-v2";' },
    );
    await session.lifecycle.reload();
    session.introspection.getRuntime();
    expect(session.toolRegistry.get("evolving_probe")?.description).toBe("sibling-v2");
  });

  it("an explicit config runtime edit adopts the configured engine", async () => {
    writeEvolving("v1");
    const session = (await createSession({
      cwd: base, model: "mock-large", runtime: "evolving-runtime", pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    session.introspection.getRuntime();

    mkdirSync(join(base, ".codepilot"), { recursive: true });
    writeFileSync(
      join(base, ".codepilot", "config.json"),
      JSON.stringify({ runtime: "default" }),
      "utf-8",
    );
    const report = await session.lifecycle.reload();
    expect(report.runtimeNote).toContain('switched to "default"');
    expect(session.runtimeName).toBe("default");
    expect(session.toolRegistry.get("evolving_probe")).toBeUndefined();
  });
});

describe("rebindPluginRuntime unit matrix", () => {
  function hostWith(overrides: Record<string, unknown> = {}) {
    const toolRegistry = new ToolRegistry();
    return {
      runtimeName: undefined as string | undefined,
      runtime: undefined,
      pluginRuntimeOwners: {} as Record<string, string>,
      toolRegistry,
      pluginContextTransform: undefined,
      eventSink: undefined,
      ...overrides,
    };
  }

  it("no-ops for the default runtime", () => {
    const host = hostWith({ runtimeName: undefined });
    const report = rebindPluginRuntime(host, {
      present: new Set(), errors: new Map(), configuredRuntime: undefined,
    });
    expect(report.rebound).toBe(false);
    expect(host.runtime).toBeUndefined();
  });

  it("no-ops for a runtime no plugin owns", () => {
    const host = hostWith({ runtimeName: "builtin-x", pluginRuntimeOwners: {} });
    const report = rebindPluginRuntime(host, {
      present: new Set(), errors: new Map(), configuredRuntime: undefined,
    });
    expect(report.rebound).toBe(false);
  });

  it("unwirePluginSurface disposes the outgoing runtime instance", () => {
    let disposed = 0;
    const host = hostWith({
      runtime: {
        name: "plug-rt",
        prompt: async () => { throw new Error("unused"); },
        cancel: () => {},
        state: () => "idle",
        dispose: () => { disposed++; },
      },
    });
    unwirePluginSurface(host);
    expect(disposed).toBe(1);
  });

  it("unwirePluginSurface tolerates a runtime without dispose and a throwing one", () => {
    const noDispose = hostWith({
      runtime: { name: "x", prompt: async () => { throw new Error("unused"); }, cancel: () => {}, state: () => "idle" },
    });
    expect(() => unwirePluginSurface(noDispose)).not.toThrow();
    const throwing = hostWith({
      runtime: {
        name: "y",
        prompt: async () => { throw new Error("unused"); },
        cancel: () => {},
        state: () => "idle",
        dispose: () => { throw new Error("plugin teardown bug"); },
      },
    });
    expect(() => unwirePluginSurface(throwing)).not.toThrow();
  });

  it("unwirePluginSurface removes only plugin-sourced tools", () => {
    const toolRegistry = new ToolRegistry();
    const host = hostWith({ toolRegistry });
    const z = { parse: (v: unknown) => v } as never;
    toolRegistry.register({
      name: "builtin_keep", description: "", inputSchema: z,
      execute: async () => ({ content: "" }),
    } as never);
    toolRegistry.register({
      name: "plugin_drop", description: "", inputSchema: z, source: "plugin",
      execute: async () => ({ content: "" }),
    } as never);
    unwirePluginSurface(host);
    expect(toolRegistry.get("builtin_keep")).toBeDefined();
    expect(toolRegistry.get("plugin_drop")).toBeUndefined();
  });

  it("a synchronously throwing sink close does not abort the unwire", () => {
    const toolRegistry = new ToolRegistry();
    const z = { parse: (v: unknown) => v } as never;
    toolRegistry.register({
      name: "plugin_drop", description: "", inputSchema: z, source: "plugin",
      execute: async () => ({ content: "" }),
    } as never);
    const host = hostWith({
      toolRegistry,
      eventSink: {
        close() { throw new Error("broken plugin sink"); },
      } as never,
    });
    expect(() => unwirePluginSurface(host)).not.toThrow();
    expect(toolRegistry.get("plugin_drop")).toBeUndefined();
    expect(host.eventSink).toBeUndefined();
  });

  it("a rejecting sink close neither aborts nor raises an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const host = hostWith({
        eventSink: {
          close: () => Promise.reject(new Error("async broken sink")),
        } as never,
      });
      expect(() => unwirePluginSurface(host)).not.toThrow();
      expect(host.eventSink).toBeUndefined();
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

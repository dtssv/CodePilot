// Plugin runtime hot rebind: reload re-imports a changed runtime module (the
// import URL keys on content) and rebinds the live session: clean reload →
// invalidate so the next resolution rewires tools/transform/sink; failed or
// untrusted edit → the in-memory runtime keeps running; removal → degrade to
// the default loop.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runtimeRegistry } from "@codepilot/agentloop/runtime.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { getUserConfigPath } from "@codepilot/platform/configPaths.js";
import { rebindPluginRuntime, unwirePluginSurface } from "@codepilot/plugins/runtimeRebind.js";
import { PluginState } from "../src/pluginState.js";
import { createSession } from "../src/sessionUtils.js";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** Approves every plugin (tests exercise rebinding, not the consent gate). */
const APPROVE_ALL = { isTrusted: () => true };

let base: string;

/** Plugins under test opt into in-process execution, which is only allowed
 * for user-installed plugins (project plugs are always isolated). */
function pluginDir(name: string): string {
  return join(homedir(), ".codepilot", "plugins", name);
}

function writePlugin(name: string, manifest: Record<string, unknown>, files: Record<string, string>): void {
  const dir = pluginDir(name);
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
      permissions: ["runtime", "tools", "fileWrite"],
      runtime: "./runtime.mjs",
    },
    { "runtime.mjs": evolvingModule(version, evalLogPath()) },
  );
}

type SessionSurface = {
  toolRegistry: ToolRegistry;
  runtimeName?: string;
  introspection: { getRuntime(): { name: string; ready?: Promise<void> } };
  getRuntime(): { name: string };
  reload(): Promise<{ runtimeNote: string }>;
};

async function bootRuntime(session: SessionSurface): Promise<{ name: string; ready?: Promise<void> }> {
  const rt = session.introspection.getRuntime();
  if (rt.ready) await rt.ready;
  return rt;
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "codepilot-rebind-"));
  rmSync(pluginDir("evolving"), { recursive: true, force: true });
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  rmSync(pluginDir("evolving"), { recursive: true, force: true });
  runtimeRegistry.unregister("evolving-runtime");
});

describe.skipIf(!isolatedWorkerSandboxAvailable)("plugin runtime hot rebind", () => {
  it("an edited runtime module takes effect on reload — the hot-reload proof", async () => {
    writeEvolving("v1");
    const session = (await createSession({
      cwd: base,
      model: "mock-large",
      runtime: "evolving-runtime",
      pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    const first = await bootRuntime(session);
    expect(session.toolRegistry.get("evolving_probe")?.description).toBe("v1");

    writeEvolving("v2");
    const report = await session.lifecycle.reload();
    expect(report.runtimeNote).toContain("rebound");

    const second = await bootRuntime(session);
    expect(second).not.toBe(first); // fresh instance, not the cached one
    expect(session.toolRegistry.get("evolving_probe")?.description).toBe("v2");
  });

  it("an unchanged plugin re-imports to the SAME module instance — no duplication", async () => {
    writePlugin(
      "evolving",
      {
        name: "evolving",
        description: "d",
        version: "1.0.0",
        permissions: ["runtime", "tools", "fileWrite", "inProcessRuntime"],
        runtime: { module: "./runtime.mjs", isolated: false },
      },
      { "runtime.mjs": evolvingModule("v1", evalLogPath()) },
    );
    const session = (await createSession({
      cwd: base,
      model: "mock-large",
      runtime: "evolving-runtime",
      pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    await bootRuntime(session);
    expect(evalCount()).toBe(1);

    await session.lifecycle.reload();
    // The reload re-imported through the identical content-addressed path —
    // the module cache returned the existing instance instead of re-evaluating.
    expect(evalCount()).toBe(1);

    writePlugin(
      "evolving",
      {
        name: "evolving",
        description: "d",
        version: "1.0.0",
        permissions: ["runtime", "tools", "fileWrite", "inProcessRuntime"],
        runtime: { module: "./runtime.mjs", isolated: false },
      },
      { "runtime.mjs": evolvingModule("v2", evalLogPath()) },
    );
    await session.lifecycle.reload();
    expect(evalCount()).toBe(2);
  });

  it("a broken edit keeps the in-memory runtime running", async () => {
    writeEvolving("v1");
    const session = (await createSession({
      cwd: base,
      model: "mock-large",
      runtime: "evolving-runtime",
      pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    const first = await bootRuntime(session);

    writePlugin(
      "evolving",
      {
        name: "evolving",
        description: "d",
        version: "1.0.0",
        permissions: ["runtime", "tools", "fileWrite"],
        runtime: "./runtime.mjs",
      },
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
      cwd: base,
      model: "mock-large",
      runtime: "evolving-runtime",
      pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    await bootRuntime(session);
    expect(session.toolRegistry.get("evolving_probe")).toBeDefined();

    rmSync(pluginDir("evolving"), {
      recursive: true,
      force: true,
    });
    const report = await session.lifecycle.reload();
    expect(report.runtimeNote).toContain("fell back to the default runtime");
    expect(session.runtimeName).toBeUndefined();
    expect(session.toolRegistry.get("evolving_probe")).toBeUndefined();
    expect(session.introspection.getRuntime().name).toBe("default");
  });

  it("a v2 that wires nothing leaves no stale tools behind", async () => {
    writeEvolving("v1");
    const session = (await createSession({
      cwd: base,
      model: "mock-large",
      runtime: "evolving-runtime",
      pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    await bootRuntime(session);
    expect(session.toolRegistry.get("evolving_probe")).toBeDefined();

    // v2 keeps the runtime but wires no tools at all.
    writePlugin(
      "evolving",
      {
        name: "evolving",
        description: "d",
        version: "1.0.0",
        permissions: ["runtime", "tools", "fileWrite"],
        runtime: "./runtime.mjs",
      },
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
    await bootRuntime(session); // re-resolve through the v2 factory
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
      {
        name: "evolving",
        description: "d",
        version: "1.0.0",
        permissions: ["runtime", "tools", "fileWrite"],
        runtime: "./runtime.mjs",
      },
      {
        "runtime.mjs": entry,
        "answer.mjs": 'export const answer = "sibling-v1";',
      },
    );
    const session = (await createSession({
      cwd: base,
      model: "mock-large",
      runtime: "evolving-runtime",
      pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    await bootRuntime(session);
    expect(session.toolRegistry.get("evolving_probe")?.description).toBe("sibling-v1");

    writePlugin(
      "evolving",
      {
        name: "evolving",
        description: "d",
        version: "1.0.0",
        permissions: ["runtime", "tools", "fileWrite"],
        runtime: "./runtime.mjs",
      },
      {
        "runtime.mjs": entry,
        "answer.mjs": 'export const answer = "sibling-v2";',
      },
    );
    await session.lifecycle.reload();
    await bootRuntime(session);
    expect(session.toolRegistry.get("evolving_probe")?.description).toBe("sibling-v2");
  });

  it("an explicit config runtime edit adopts the configured engine", async () => {
    writeEvolving("v1");
    const session = (await createSession({
      cwd: base,
      model: "mock-large",
      runtime: "evolving-runtime",
      pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    session.introspection.getRuntime();

    mkdirSync(join(getUserConfigPath(), ".."), { recursive: true });
    writeFileSync(getUserConfigPath(), JSON.stringify({ runtime: "default" }), "utf-8");
    const report = await session.lifecycle.reload().finally(() => rmSync(getUserConfigPath()));
    expect(report.runtimeNote).toContain('switched to "default"');
    expect(session.runtimeName).toBe("default");
    expect(session.toolRegistry.get("evolving_probe")).toBeUndefined();
  });
});

describe("rebindPluginRuntime unit matrix", () => {
  function hostWith(overrides: Record<string, unknown> = {}) {
    const toolRegistry = new ToolRegistry();
    const host: Record<string, unknown> = {
      runtimeName: undefined as string | undefined,
      runtime: undefined,
      pluginRuntimeOwners: {} as Record<string, string>,
      toolRegistry,
      pluginState: new PluginState(),
      eventSink: undefined,
      ...overrides,
    };
    host.setRuntimeName = (value: unknown) => {
      host.runtimeName = value;
    };
    host.setRuntime = (value: unknown) => {
      host.runtime = value;
    };
    host.setEventSink = (value: unknown) => {
      host.eventSink = value;
    };
    return host;
  }

  it("no-ops for the default runtime", () => {
    const host = hostWith({ runtimeName: undefined });
    const report = rebindPluginRuntime(host, {
      present: new Set(),
      errors: new Map(),
      configuredRuntime: undefined,
    });
    expect(report.rebound).toBe(false);
    expect(host.runtime).toBeUndefined();
  });

  it("no-ops for a runtime no plugin owns", () => {
    const host = hostWith({
      runtimeName: "builtin-x",
      pluginRuntimeOwners: {},
    });
    const report = rebindPluginRuntime(host, {
      present: new Set(),
      errors: new Map(),
      configuredRuntime: undefined,
    });
    expect(report.rebound).toBe(false);
  });

  it("unwirePluginSurface disposes the outgoing runtime instance", () => {
    let disposed = 0;
    const host = hostWith({
      runtime: {
        name: "plug-rt",
        prompt: async () => {
          throw new Error("unused");
        },
        cancel: () => {},
        state: () => "idle",
        dispose: () => {
          disposed++;
        },
      },
    });
    unwirePluginSurface(host);
    expect(disposed).toBe(1);
  });

  it("unwirePluginSurface tolerates a runtime without dispose and a throwing one", () => {
    const noDispose = hostWith({
      runtime: {
        name: "x",
        prompt: async () => {
          throw new Error("unused");
        },
        cancel: () => {},
        state: () => "idle",
      },
    });
    expect(() => unwirePluginSurface(noDispose)).not.toThrow();
    const throwing = hostWith({
      runtime: {
        name: "y",
        prompt: async () => {
          throw new Error("unused");
        },
        cancel: () => {},
        state: () => "idle",
        dispose: () => {
          throw new Error("plugin teardown bug");
        },
      },
    });
    expect(() => unwirePluginSurface(throwing)).not.toThrow();
  });

  it("unwirePluginSurface removes only plugin-sourced tools", () => {
    const toolRegistry = new ToolRegistry();
    const host = hostWith({ toolRegistry });
    const z = { parse: (v: unknown) => v } as never;
    toolRegistry.register({
      name: "builtin_keep",
      description: "",
      inputSchema: z,
      execute: async () => ({ content: "" }),
    } as never);
    toolRegistry.register({
      name: "plugin_drop",
      description: "",
      inputSchema: z,
      source: "plugin",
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
      name: "plugin_drop",
      description: "",
      inputSchema: z,
      source: "plugin",
      execute: async () => ({ content: "" }),
    } as never);
    const host = hostWith({
      toolRegistry,
      eventSink: {
        close() {
          throw new Error("broken plugin sink");
        },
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

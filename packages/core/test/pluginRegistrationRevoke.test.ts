// Era-scoped registration revocation. A plugin may stash its toolkit and
// register from asynchronous runtime code; once the owning runtime era is
// torn down (rebind/removal), that stashed toolkit is dead weight. Late
// registration through it must be refused — otherwise a tool owned by no
// live runtime enters the registry and answers model calls.

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { createSession } from "../src/session/session-utils.js";
import { runtimeRegistry } from "@codepilot/agentloop/runtime.js";
import type { ToolRegistry } from "@codepilot/toolkernel/types.js";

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

/** Runtime module that stashes its toolkit on globalThis so the test can
 * fire registrations after the era that toolkit belonged to is gone. */
function stashingModule(version: string): string {
  return `
export default {
  name: "stashing-runtime",
  create(deps) {
    globalThis.__stashedToolkit__${version} = deps.toolkit;
    deps.toolkit.registerTool({
      name: "stashed_probe_${version}",
      description: "${version}",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: "${version}" }),
    });
    return {
      name: "stashing-runtime",
      async prompt() { return { events: [], hadToolCalls: false, finalText: "${version}" }; },
      cancel() {},
      state() { return "idle"; },
    };
  },
};
`;
}

function writeStashing(version: string): void {
  writePlugin(
    "stashing",
    {
      name: "stashing",
      description: "d",
      version: "1.0.0",
      permissions: ["runtime", "tools"],
      runtime: "./runtime.mjs",
    },
    { "runtime.mjs": stashingModule(version) },
  );
}

type SessionSurface = {
  toolRegistry: ToolRegistry;
  reload(): Promise<{ runtimeNote: string }>;
};

function probeTool(name: string) {
  return {
    name,
    description: "late",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: "late" }),
  };
}

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "codepilot-revoke-"));
  delete (globalThis as Record<string, unknown>).__stashedToolkit__v1;
  delete (globalThis as Record<string, unknown>).__stashedToolkit__v2;
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  runtimeRegistry.unregister("stashing-runtime");
  delete (globalThis as Record<string, unknown>).__stashedToolkit__v1;
  delete (globalThis as Record<string, unknown>).__stashedToolkit__v2;
});

describe("era-scoped registration revocation", () => {
  it("registration through a stashed pre-rebind toolkit is refused after the era ends", async () => {
    writeStashing("v1");
    const session = (await createSession({
      cwd: base, model: "mock-large", runtime: "stashing-runtime", pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    session.introspection.getRuntime();
    expect(session.toolRegistry.get("stashed_probe_v1")).toBeDefined();
    const staleToolkit = (globalThis as Record<string, unknown>).__stashedToolkit__v1 as {
      registerTool(def: ReturnType<typeof probeTool>): void;
    };
    expect(staleToolkit).toBeDefined();

    // Rebind: v2 takes over — the v1 era's tools leave and its toolkit dies.
    writeStashing("v2");
    const report = await session.lifecycle.reload();
    expect(report.runtimeNote).toContain("rebound");
    session.introspection.getRuntime(); // v2 resolves
    expect(session.toolRegistry.get("stashed_probe_v2")).toBeDefined();

    // The stashed v1 toolkit fires late — a tool owned by no live runtime.
    staleToolkit.registerTool(probeTool("late_orphan"));
    expect(session.toolRegistry.get("late_orphan")).toBeUndefined();
  });

  it("registration through the CURRENT era toolkit still lands after rebind", async () => {
    writeStashing("v1");
    const session = (await createSession({
      cwd: base, model: "mock-large", runtime: "stashing-runtime", pluginTrust: APPROVE_ALL,
    })) as unknown as SessionSurface;
    session.introspection.getRuntime();
    writeStashing("v2");
    await session.lifecycle.reload();
    session.introspection.getRuntime();
    const liveToolkit = (globalThis as Record<string, unknown>).__stashedToolkit__v2 as {
      registerTool(def: ReturnType<typeof probeTool>): void;
    };
    liveToolkit.registerTool(probeTool("live_latecomer"));
    // Asynchronous post-create registration is legitimate for the live era.
    expect(session.toolRegistry.get("live_latecomer")).toBeDefined();
  });
});

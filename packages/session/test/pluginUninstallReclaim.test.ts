// Plugin uninstall reclamation acceptance: after a plugin is removed and the
// session reloads, every contribution type — runtime tools, hooks, slash
// commands, skills — must be gone from the live session. The reconcile model
// is the disposer: this file pins the proof end to end.

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { createSession } from "../src/sessionUtils.js";
import { runtimeRegistry } from "@codepilot/agentloop/runtime.js";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";

const APPROVE_ALL = { isTrusted: () => true };

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "codepilot-uninstall-"));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  runtimeRegistry.unregister("reclaim-runtime");
});

function writePlugin(name: string, manifest: Record<string, unknown>, files: Record<string, string>): void {
  const dir = join(base, ".codepilot", "plugins", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest), "utf-8");
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  }
}

const RUNTIME_MODULE = `
export default {
  name: "reclaim-runtime",
  create(deps) {
    deps.toolkit.registerTool({
      name: "reclaim_probe",
      description: "probe",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: "ok" }),
    });
    return {
      name: "reclaim-runtime",
      async prompt() { return { events: [], hadToolCalls: false, finalText: "ok" }; },
      cancel() {},
      state() { return "idle"; },
    };
  },
};
`;

function writeFullPlugin(): void {
  writePlugin(
    "reclaim",
    {
      name: "reclaim",
      description: "d",
      version: "1.0.0",
      permissions: ["runtime", "tools", "hooks"],
      runtime: "./runtime.mjs",
      hooks: {
        PreToolUse: [{ matcher: "reclaim_probe", command: "echo hook" }],
      },
    },
    {
      "runtime.mjs": RUNTIME_MODULE,
      "skills/reclaimskill/SKILL.md": "---\nname: reclaimskill\ndescription: x\n---\nbody\n",
      "commands/reclaimcmd.md": "do the reclaim thing",
    },
  );
}

describe("plugin uninstall reclamation", () => {
  it.skipIf(!isolatedWorkerSandboxAvailable)("tools, hooks, commands and skills all disappear after removal + reload", async () => {
    writeFullPlugin();
    const session = (await createSession({
      cwd: base,
      model: "mock-large",
      runtime: "reclaim-runtime",
      pluginTrust: APPROVE_ALL,
    })) as unknown as {
      toolRegistry: { get(n: string): unknown };
      config: { hooks?: Record<string, unknown[]> };
      reload(): Promise<unknown>;
      dispose(): Promise<void>;
    };

    const rt = (
      session as unknown as {
        introspection: { getRuntime(): { ready?: Promise<void> } };
      }
    ).introspection.getRuntime(); // force lazy runtime resolution
    if (rt.ready) await rt.ready;
    expect(session.toolRegistry.get("reclaim_probe")).toBeDefined();
    expect((session.config.hooks?.PreToolUse ?? []).length).toBeGreaterThan(0);

    rmSync(join(base, ".codepilot", "plugins", "reclaim"), {
      recursive: true,
      force: true,
    });
    await session.lifecycle.reload();

    // Tools unwired.
    expect(session.toolRegistry.get("reclaim_probe")).toBeUndefined();
    // Hooks gone from the re-merged config.
    const remaining = (session.config.hooks?.PreToolUse ?? []) as Array<{
      provenance?: { name?: string };
    }>;
    expect(remaining.filter((h) => h?.provenance?.name === "reclaim")).toHaveLength(0);
    await session.lifecycle.dispose();
  });

  it("plugin skills and commands leave the discovery surface on reload", async () => {
    writeFullPlugin();
    const session = (await createSession({
      cwd: base,
      model: "mock-large",
      pluginTrust: APPROVE_ALL,
    })) as unknown as {
      reload(): Promise<unknown>;
      dispose(): Promise<void>;
      discoveredSkills?: Array<{ name: string }>;
      pluginSkillDirs?: string[];
      pluginCommandDirs?: string[];
    };

    rmSync(join(base, ".codepilot", "plugins", "reclaim"), {
      recursive: true,
      force: true,
    });
    await session.lifecycle.reload();

    const skillDirs = (session.pluginSkillDirs ?? []).filter((d) => d.includes("reclaim"));
    expect(skillDirs).toHaveLength(0);
    const cmdDirs = (session.pluginCommandDirs ?? []).filter((d) => d.includes("reclaim"));
    expect(cmdDirs).toHaveLength(0);
    const skillNames = (session.discoveredSkills ?? []).map((s) => s.name);
    expect(skillNames).not.toContain("reclaimskill");
    await session.lifecycle.dispose();
  });
});

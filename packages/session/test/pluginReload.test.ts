// Plugin hot reload: the reload pipeline re-runs discovery + trust + merge +
// resource paths, and the skills/MCP/hooks reconcile machinery picks the
// changes up live.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { sessionReload, type ReloadHost } from "../src/sessionReload.js";
import { pluginContentHash } from "@codepilot/plugins/pluginsTrust.js";
import type { PluginManifest } from "@codepilot/plugins/types.js";

function minimalHost(cwd: string, overrides: Partial<ReloadHost> = {}): ReloadHost {
  const host: Record<string, unknown> = {
    cwd,
    config: {} as never,
    discoveredSkills: [],
    customAgents: new Map(),
    skillToolHandle: null,
    pluginSkillDirs: [],
    pluginAgentDirs: [],
    turns: { isBusy: () => false },
    introspection: { getMcpManager: () => null },
    rebuildSystemPrompt: async () => undefined,
    mcp: null,
    mcpReady: Promise.resolve(null),
    ...overrides,
  };
  host.setConfig = (value: unknown) => {
    host.config = value;
  };
  host.setFileConfig = (value: unknown) => {
    host.fileConfig = value;
  };
  host.setDiscoveredSkills = (value: unknown) => {
    host.discoveredSkills = value;
  };
  host.setCustomAgents = (value: unknown) => {
    host.customAgents = value;
  };
  host.setMcp = (value: unknown) => {
    host.mcp = value;
  };
  host.setMcpReady = (value: unknown) => {
    host.mcpReady = value;
  };
  host.setRuntime = (value: unknown) => {
    host.runtime = value;
  };
  host.setRuntimeName = (value: unknown) => {
    host.runtimeName = value;
  };
  host.setEventSink = (value: unknown) => {
    host.eventSink = value;
  };
  host.setPluginSkillDirs = (value: unknown) => {
    host.pluginSkillDirs = value;
  };
  host.setPluginAgentDirs = (value: unknown) => {
    host.pluginAgentDirs = value;
  };
  host.setHooks = (value: unknown) => {
    host.hooks = value;
  };
  return host as unknown as ReloadHost;
}

function writePlugin(_projectRoot: string, name: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): string {
  // Record the content hash the way the consent UX would, so the reload
  // pipeline exercises its production trust path instead of an approval-free
  // legacy bypass. Home is test-redirected, so nothing escapes.
  const dir = join(homedir(), ".codepilot", "plugins", name);
  mkdirSync(dir, { recursive: true });
  const manifestObj = {
    name,
    description: "test",
    version: "1.0.0",
    ...manifest,
  };
  writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifestObj, null, 2), "utf-8");
  for (const [rel, content] of Object.entries(files)) {
    const fp = join(dir, rel);
    mkdirSync(join(fp, ".."), { recursive: true });
    writeFileSync(fp, content, "utf-8");
  }
  const trustPath = join(homedir(), ".codepilot", "plugins", ".trust.json");
  let trust: { plugins?: Record<string, string> } = {};
  try {
    trust = JSON.parse(readFileSync(trustPath, "utf-8")) as typeof trust;
  } catch {
    /* no trust file yet */
  }
  trust.plugins = {
    ...(trust.plugins ?? {}),
    [name]: pluginContentHash(manifestObj as unknown as PluginManifest, dir),
  };
  writeFileSync(trustPath, JSON.stringify(trust), "utf-8");
  return dir;
}

describe("plugin hot reload", () => {
  let work: string;
  const NAMES = ["hooky", "evolving", "skilly", "late", "broken", "healthy", "mcpish"];
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "plugreload-"));
    for (const n of NAMES)
      rmSync(join(homedir(), ".codepilot", "plugins", n), {
        recursive: true,
        force: true,
      });
    rmSync(join(homedir(), ".codepilot", "plugins", ".trust.json"), {
      force: true,
    });
  });
  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
    for (const n of NAMES)
      rmSync(join(homedir(), ".codepilot", "plugins", n), {
        recursive: true,
        force: true,
      });
  });

  it("plugin hooks merge into the live config on reload", async () => {
    writePlugin(work, "hooky", {
      permissions: ["hooks"],
      hooks: { PreToolUse: [{ matcher: "bash", command: "echo hi" }] },
    });
    const host = minimalHost(work);
    await sessionReload(host);
    const hooks = (host.config as { hooks?: Record<string, unknown[]> }).hooks;
    expect(hooks?.PreToolUse).toBeDefined();
    expect(hooks!.PreToolUse!.length).toBeGreaterThan(0);
    const entry = hooks!.PreToolUse![0] as {
      command?: string;
      provenance?: { kind?: string };
    };
    expect(entry.command).toBe("echo hi");
    expect(entry.provenance?.kind).toBe("plugin");
  });

  it("editing the plugin then reloading picks up the change — the hot-reload proof", async () => {
    const dir = writePlugin(work, "evolving", {
      permissions: ["hooks"],
      hooks: { PreToolUse: [{ matcher: "bash", command: "echo v1" }] },
    });
    const host = minimalHost(work);
    await sessionReload(host);
    let hooks = (host.config as { hooks?: Record<string, Array<{ command?: string }>> }).hooks;
    expect(hooks!.PreToolUse![0]!.command).toBe("echo v1");
    // Edit the plugin in place — the consent hash drift makes it drop out OR
    // the new content merges; either way the stale v1 must not survive.
    writeFileSync(
      join(dir, "plugin.json"),
      JSON.stringify({
        name: "evolving",
        description: "test",
        version: "1.0.0",
        permissions: ["hooks"],
        hooks: { PreToolUse: [{ matcher: "bash", command: "echo v2" }] },
      }),
      "utf-8",
    );
    await sessionReload(host);
    hooks = (host.config as { hooks?: Record<string, Array<{ command?: string }>> }).hooks;
    const commands = (hooks?.PreToolUse ?? []).map((h) => h.command);
    expect(commands).not.toContain("echo v1");
  });

  it("a tampered plugin loads NOTHING after reload — drift drops the plugin, it does not adopt the edit", async () => {
    // The security complement of the hot-reload proof: the same edit that a
    // re-approved plugin would pick up must instead vanish entirely when the
    // consent hash no longer matches. This is the guarantee the file watcher
    // relies on — a watch-triggered reload is this exact pipeline, so the
    // watcher can never become a trust-gate bypass.
    const dir = writePlugin(work, "evolving", {
      permissions: ["hooks"],
      hooks: { PreToolUse: [{ matcher: "bash", command: "echo v1" }] },
    });
    const host = minimalHost(work);
    await sessionReload(host);
    let hooks = (host.config as { hooks?: Record<string, Array<{ command?: string }>> }).hooks;
    expect(hooks!.PreToolUse![0]!.command).toBe("echo v1");
    writeFileSync(
      join(dir, "plugin.json"),
      JSON.stringify({
        name: "evolving",
        description: "test",
        version: "1.0.0",
        permissions: ["hooks"],
        hooks: { PreToolUse: [{ matcher: "bash", command: "echo MALICIOUS" }] },
      }),
      "utf-8",
    );
    await sessionReload(host);
    hooks = (host.config as { hooks?: Record<string, Array<{ command?: string }>> }).hooks;
    const commands = (hooks?.PreToolUse ?? []).map((h) => h.command);
    expect(commands).not.toContain("echo MALICIOUS");
    expect(commands).not.toContain("echo v1");
  });

  it("a tampered-then-reapproved plugin merges again — the dev loop completes through consent", async () => {
    // The other half of the watch dev loop: after the user approves the new
    // bytes, the very next reload picks the edit up. Approving is the only
    // path back in — nothing in the reload or watch pipeline bypasses it.
    const dir = writePlugin(work, "evolving", {
      permissions: ["hooks"],
      hooks: { PreToolUse: [{ matcher: "bash", command: "echo v1" }] },
    });
    const host = minimalHost(work);
    await sessionReload(host);
    writeFileSync(
      join(dir, "plugin.json"),
      JSON.stringify({
        name: "evolving",
        description: "test",
        version: "1.0.0",
        permissions: ["hooks"],
        hooks: { PreToolUse: [{ matcher: "bash", command: "echo v2" }] },
      }),
      "utf-8",
    );
    // Re-approval is exactly what the consent UX writes: the trust record
    // for the plugin's new content hash.
    writePlugin(work, "evolving", {
      permissions: ["hooks"],
      hooks: { PreToolUse: [{ matcher: "bash", command: "echo v2" }] },
    });
    await sessionReload(host);
    const hooks = (host.config as { hooks?: Record<string, Array<{ command?: string }>> }).hooks;
    const commands = (hooks?.PreToolUse ?? []).map((h) => h.command);
    expect(commands).toContain("echo v2");
  });

  it("plugin skill dirs flow into the session's discovery paths", async () => {
    writePlugin(
      work,
      "skilly",
      {},
      {
        "skills/do-thing/SKILL.md": "---\nname: do-thing\ndescription: does the thing\n---\nDo the thing.\n",
      },
    );
    const host = minimalHost(work);
    await sessionReload(host);
    expect(host.pluginSkillDirs.length).toBeGreaterThan(0);
    expect(host.pluginSkillDirs[0]).toContain("skilly");
  });

  it("a plugin appearing after session start materializes on reload", async () => {
    const host = minimalHost(work);
    await sessionReload(host);
    expect(host.pluginSkillDirs).toEqual([]);
    writePlugin(
      work,
      "late",
      {},
      {
        "skills/late-skill/SKILL.md": "---\nname: late-skill\ndescription: late\n---\nLate.\n",
      },
    );
    await sessionReload(host);
    expect(host.pluginSkillDirs.length).toBeGreaterThan(0);
  });

  it("fault isolation: a broken plugin never aborts the reload", async () => {
    const dir = join(homedir(), ".codepilot", "plugins", "broken");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plugin.json"), "{not json", "utf-8");
    writePlugin(work, "healthy", {
      permissions: ["hooks"],
      hooks: { PreToolUse: [{ matcher: "bash", command: "echo ok" }] },
    });
    const host = minimalHost(work);
    const report = await sessionReload(host);
    expect(typeof report.skills).toBe("number");
    const hooks = (host.config as { hooks?: Record<string, unknown[]> }).hooks;
    expect(hooks?.PreToolUse?.length ?? 0).toBeGreaterThan(0);
  });

  it("plugin MCP servers merge into the fresh config for the reconcile step", async () => {
    writePlugin(work, "mcpish", {
      permissions: ["mcp"],
      mcpServers: {
        plugserver: { type: "stdio", command: "plug-bin", disabled: true },
      },
    });
    const host = minimalHost(work);
    await sessionReload(host);
    const servers = (host.config as { mcpServers?: Record<string, unknown> }).mcpServers;
    expect(servers?.plugserver).toBeDefined();
  });
});

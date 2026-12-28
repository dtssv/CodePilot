// Extension-point audit: schema validation, trust/containment outcomes and
// admission evidence for plugin contributions must land in the durable
// session event log — not only as ephemeral stderr lines. The audit question
// "why is this capability active or absent in this session?" must be
// answerable from the transcript alone.

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { isolatedWorkerSandboxAvailable } from "./isolatedSandbox.js";
import { createSession } from "@codepilot/session/sessionUtils.js";

const APPROVE_ALL = { isTrusted: () => true };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "cp-extaudit-"));
  dirs.push(d);
  return d;
}

function writePlugin(base: string, name: string, manifest: Record<string, unknown> | string, files: Record<string, string> = {}): void {
  const dir = join(base, ".codepilot", "plugins", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plugin.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest), "utf-8");
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf-8");
  }
}

type AuditRow = {
  type: "extension_audit";
  extension: string;
  kind: string;
  subject: string;
  outcome: string;
  detail?: string;
};

async function auditRows(session: unknown): Promise<AuditRow[]> {
  const events = (session as { history: { getEvents(): { type: string }[] } }).history.getEvents();
  return events.filter((e): e is AuditRow => e.type === "extension_audit");
}

describe("extension audit at session construction", () => {
  it("records a schema-validation rejection for a malformed plugin manifest", async () => {
    const dir = tmp();
    writePlugin(dir, "broken", "{ not valid json");
    const session = await createSession({
      cwd: dir,
      model: "mock-large",
      pluginTrust: APPROVE_ALL,
    });
    const rows = await auditRows(session);
    const schemaRow = rows.find((r) => r.kind === "schema_validation" && r.outcome === "rejected");
    expect(schemaRow).toBeDefined();
    expect(schemaRow!.extension).toBe("plugin");
  });

  it("records failure containment for a runtime module that fails to load", async () => {
    const dir = tmp();
    writePlugin(
      dir,
      "badruntime",
      {
        name: "badruntime",
        description: "d",
        version: "1.0.0",
        permissions: ["runtime"],
        runtime: "./rt.mjs",
      },
      { "rt.mjs": "export default { this is not valid javascript" },
    );
    const session = await createSession({
      cwd: dir,
      model: "mock-large",
      pluginTrust: APPROVE_ALL,
    });
    const rows = await auditRows(session);
    const row = rows.find((r) => r.kind === "failure_containment" && r.subject === "badruntime");
    expect(row).toBeDefined();
  });

  it.skipIf(!isolatedWorkerSandboxAvailable)("records admission evidence for a cleanly loaded plugin", async () => {
    const dir = tmp();
    writePlugin(
      dir,
      "good",
      {
        name: "good",
        description: "d",
        version: "1.0.0",
        permissions: ["runtime"],
        runtime: "./rt.mjs",
      },
      {
        "rt.mjs": `export default {
  name: "good-runtime",
  create() {
    return { name: "good-runtime", async prompt() { return { events: [], hadToolCalls: false, finalText: "ok" }; }, cancel() {}, state() { return "idle"; } };
  },
};`,
      },
    );
    const session = await createSession({
      cwd: dir,
      model: "mock-large",
      pluginTrust: APPROVE_ALL,
    });
    const rows = await auditRows(session);
    const admitted = rows.find((r) => r.kind === "registration" && r.subject === "good" && r.outcome === "ok");
    expect(admitted).toBeDefined();
  });

  it("a project with no plugins writes no audit noise", async () => {
    const dir = tmp();
    const session = await createSession({ cwd: dir, model: "mock-large" });
    const rows = await auditRows(session);
    expect(rows).toHaveLength(0);
  });

  it("records reload-time admission rows into the live transcript", async () => {
    // The reload pipeline re-runs discovery + load against current plugin
    // state; the same admission questions apply to the post-reload
    // capability surface, and the rows land in the transcript rather than
    // only as stderr lines.
    const { sessionReload } = await import("@codepilot/session/sessionReload.js");
    const dir = tmp();
    writePlugin(dir, "reloadgood", {
      name: "reloadgood",
      description: "d",
      version: "1.0.0",
    });
    const events: {
      type: string;
      kind?: string;
      outcome?: string;
      subject?: string;
    }[] = [];
    const host: Record<string, unknown> = {
      cwd: dir,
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
      events: events as never[],
      persistEvent: async () => undefined,
      appendEvent: (row: never) => {
        events.push(row);
      },
      notify: () => undefined,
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
    await sessionReload(host as never);
    const rows = events.filter((e) => e.type === "extension_audit");
    expect(rows.some((r) => r.kind === "registration" && r.subject === "reloadgood" && r.outcome === "ok")).toBe(true);
  });
});

// End-to-end trust-grant reload: an untrusted project's resources stay absent
// at session start, and granting trust brings them live WITHOUT restart.
// Also covers the reload config swap preserving session-mutated model state.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverCustomAgents } from "@codepilot/skills/customAgents.js";
import { setProjectTrust } from "@codepilot/trust/projectTrust.js";
import { afterEach, describe, expect, it } from "vitest";
import { createSession } from "../src/session.js";

// This file exercises the trust gate itself — strip the suite-wide
// trust-everything escape hatch (forked workers are file-scoped).
delete process.env.CODEPILOT_PROJECT_TRUST;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = join(tmpdir(), `cp-trustreload-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d, { recursive: true });
  dirs.push(d);
  return d;
}

function seedProject(dir: string): void {
  mkdirSync(join(dir, ".codepilot", "agents"), { recursive: true });
  mkdirSync(join(dir, ".codepilot", "skills", "proj-skill"), {
    recursive: true,
  });
  writeFileSync(join(dir, ".codepilot", "agents", "reviewer.md"), "---\nname: reviewer\ndescription: reviews code\n---\nYou review code.");
  writeFileSync(join(dir, ".codepilot", "skills", "proj-skill", "SKILL.md"), "---\nname: proj-skill\n---\nskill body");
  writeFileSync(join(dir, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
}

describe("custom agents trust gate", () => {
  it("project agents vanish untrusted, appear trusted; user agents unaffected", async () => {
    const proj = tmp();
    seedProject(proj);
    const userDir = join(tmp(), "user-agents");
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, "mine.md"), "---\nname: mine\ndescription: mine\n---\nbody");

    const untrusted = await discoverCustomAgents(proj, {
      userDir,
      trusted: false,
    });
    expect(untrusted.has("reviewer")).toBe(false);
    expect(untrusted.has("mine")).toBe(true);

    const trusted = await discoverCustomAgents(proj, {
      userDir,
      trusted: true,
    });
    expect(trusted.has("reviewer")).toBe(true);
  });

  it("the agents dir itself makes a project trust-requiring", async () => {
    const proj = tmp();
    mkdirSync(join(proj, ".codepilot", "agents"), { recursive: true });
    writeFileSync(join(proj, ".codepilot", "agents", "a.md"), "---\nname: a\ndescription: a\n---\nx");
    const { hasTrustRequiringResources } = await import("@codepilot/trust/projectTrust.js");
    expect(hasTrustRequiringResources(proj)).toBe(true);
  });
});

describe("trust grant reload end-to-end", () => {
  it("granting trust mid-session activates agents, skills and config without restart", async () => {
    const proj = tmp();
    seedProject(proj);
    writeFileSync(join(proj, ".codepilot", "config.json"), JSON.stringify({ maxTurns: 7 }));
    setProjectTrust(proj, false); // start untrusted so the grant is what activates the resources

    const session = await createSession({ cwd: proj });
    type Host = {
      customAgents: Map<string, unknown>;
      discoveredSkills: Array<{ name: string }>;
      config: { maxTurns?: number; mcpServers?: Record<string, unknown> };
      setProjectTrust(t: boolean): Promise<void>;
    };
    const host = session as unknown as Host;

    // Untrusted at start: nothing project-controlled is live.
    expect(host.customAgents.has("reviewer")).toBe(false);
    expect(host.discoveredSkills.some((s) => s.name === "proj-skill")).toBe(false);
    expect(host.config.maxTurns).not.toBe(7);

    // The grant persists and reloads — everything activates in the live session.
    setProjectTrust(proj, true);
    await host.meta.setProjectTrust(true);

    expect(host.customAgents.has("reviewer")).toBe(true);
    expect(host.discoveredSkills.some((s) => s.name === "proj-skill")).toBe(true);
    expect(host.config.maxTurns).toBe(7);
  }, 20_000);

  it("revoking trust mid-session removes project resources on reload", async () => {
    const proj = tmp();
    seedProject(proj);
    setProjectTrust(proj, true);

    const session = await createSession({ cwd: proj });
    type Host = {
      customAgents: Map<string, unknown>;
      setProjectTrust(t: boolean): Promise<void>;
    };
    const host = session as unknown as Host;
    expect(host.customAgents.has("reviewer")).toBe(true);

    await host.meta.setProjectTrust(false);
    expect(host.customAgents.has("reviewer")).toBe(false);
  }, 20_000);

  it("a mid-session model switch survives the reload config swap", async () => {
    const proj = tmp();
    seedProject(proj);
    setProjectTrust(proj, true);
    const session = await createSession({ cwd: proj });
    type Host = {
      model: string;
      setModel(value: string): void;
      config: { maxTurns?: number };
      reload(): Promise<unknown>;
    };
    const host = session as unknown as Host;
    // Simulate what /model does: mutate the live host field, not the config.
    const originalModel = host.model;
    host.setModel("user-picked-model");
    writeFileSync(join(proj, ".codepilot", "config.json"), JSON.stringify({ maxTurns: 7 }));
    await host.lifecycle.reload();
    expect(host.config.maxTurns).toBe(7); // fresh file config applied
    expect(host.model).toBe("user-picked-model"); // session mutation survives
    void originalModel;
  }, 20_000);

  it("revoking trust takes back what the project had opened, and nothing else", async () => {
    const proj = tmp();
    const opened = join(proj, "opened");
    const outside = join(tmp(), "outside");
    const granted = join(tmp(), "granted");
    mkdirSync(join(proj, ".codepilot"), { recursive: true });
    mkdirSync(opened, { recursive: true });
    writeFileSync(
      join(proj, ".codepilot", "config.json"),
      JSON.stringify({
        permissionMode: "auto-edit",
        permissions: {
          allow: ["bash(make)"],
          deny: ["bash(make install)"],
          additionalWorkingDirectories: [opened],
        },
        sandbox: { writablePaths: [opened, outside] },
      }),
    );
    setProjectTrust(proj, true);
    const session = await createSession({
      cwd: proj,
      config: { permissions: { deny: ["bash(caller *)"] } },
    });
    try {
      const engine = session.permissionEngine;
      await session.sandbox.expandWritablePath(granted);
      expect(engine.rules().allow).toContain("bash(make)");
      expect(engine.getMode()).toBe("auto-edit");
      // A project may widen writes inside its own tree only; the external path
      // in its config is ignored rather than granted implicitly.
      expect(session.sandboxResolution.writablePaths).toEqual([opened, granted]);

      await session.meta.setProjectTrust(false);
      expect(engine.rules().allow).not.toContain("bash(make)");
      expect(engine.rules().deny).toEqual(expect.arrayContaining(["bash(make install)", "bash(caller *)"]));
      expect(engine.getMode()).not.toBe("auto-edit");
      expect(session.sandboxResolution.writablePaths).toEqual([granted]);
    } finally {
      await session.lifecycle.dispose();
    }
  }, 20_000);

  it("a mode the user switched to survives the reload", async () => {
    const proj = tmp();
    seedProject(proj);
    const session = await createSession({ cwd: proj });
    try {
      await session.permissions.setPermissionMode("ask");
      await session.meta.setProjectTrust(true);
      expect(session.permissionEngine.getMode()).toBe("ask");
    } finally {
      await session.lifecycle.dispose();
    }
  }, 20_000);
});

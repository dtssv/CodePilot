// Project trust: resource detection, store inheritance, resolution order,
// and the load/memory/skills gates that honor it.

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hasTrustRequiringResources,
  openTrustStore,
  resolveProjectTrust,
  projectTrustStateFor,
  trustStorePath,
} from "@codepilot/trust/projectTrust.js";
import { loadConfigWithSources } from "../src/config/load.js";
import { readProjectInstructions } from "@codepilot/memory/memory.js";
import { discoverSkills } from "@codepilot/skills/skills.js";

// This file tests the gate itself — the suite-wide trust-everything escape
// hatch must not leak in. Forked workers are file-scoped, so stripping it
// here affects only these tests.
delete process.env.CODEPILOT_PROJECT_TRUST;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = join(tmpdir(), `cp-trust-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d, { recursive: true });
  dirs.push(d);
  return d;
}

describe("resource detection", () => {
  it("clean repos need no decision; gated resources trigger one", () => {
    const clean = tmp();
    expect(hasTrustRequiringResources(clean)).toBe(false);
    writeFileSync(join(clean, ".mcp.json"), "{}");
    expect(hasTrustRequiringResources(clean)).toBe(true);
  });
  it("project slash commands count as trust-requiring", () => {
    const d = tmp();
    mkdirSync(join(d, ".codepilot", "commands"), { recursive: true });
    expect(hasTrustRequiringResources(d)).toBe(true);
  });

  it("memory files count as trust-requiring (system-prompt injection)", () => {
    const d = tmp();
    writeFileSync(join(d, "AGENTS.md"), "# instructions");
    expect(hasTrustRequiringResources(d)).toBe(true);
  });
});

describe("trust store", () => {
  it("persists decisions and resolves nearest ancestors", () => {
    const home = tmp();
    const proj = join(tmp(), "repo");
    const child = join(proj, "pkg", "sub");
    mkdirSync(child, { recursive: true });
    const store = openTrustStore(home);
    store.set(proj, true);
    expect(store.getNearest(child)).toEqual({ path: proj, decision: true });
    expect(store.getNearest(proj)?.decision).toBe(true);
    expect(store.getNearest(join(tmp(), "elsewhere"))).toBeUndefined();
  });

  it("a child denial shadows the parent grant; null re-inherits", () => {
    const home = tmp();
    const proj = join(tmp(), "repo");
    const child = join(proj, "evil");
    mkdirSync(child, { recursive: true });
    const store = openTrustStore(home);
    store.set(proj, true);
    store.set(child, false);
    expect(store.getNearest(child)?.decision).toBe(false);
    store.set(child, null);
    expect(store.getNearest(child)?.decision).toBe(true);
  });

  it("corrupt trust files degrade to no decisions instead of throwing", () => {
    const home = tmp();
    mkdirSync(join(home, ".codepilot"), { recursive: true });
    writeFileSync(trustStorePath(home), "not json {{{");
    expect(openTrustStore(home).getNearest("/anywhere")).toBeUndefined();
  });
});

describe("resolution order", () => {
  it("override wins; clean repos resolve trusted implicitly", async () => {
    const clean = tmp();
    writeFileSync(join(clean, "x.txt"), "hi");
    expect(await resolveProjectTrust({ cwd: clean, store: openTrustStore(tmp()) })).toBe(true);
    expect(await resolveProjectTrust({ cwd: clean, store: openTrustStore(tmp()), override: false })).toBe(false);
  });

  it("saved decisions apply; policies resolve the undecided; open trusts by default", async () => {
    const home = tmp();
    const proj = tmp();
    writeFileSync(join(proj, ".mcp.json"), "{}");
    const store = openTrustStore(home);
    expect(await resolveProjectTrust({ cwd: proj, store })).toBe(true); // opening is the trust decision
    expect(await resolveProjectTrust({ cwd: proj, store, defaultPolicy: "always" })).toBe(true);
    expect(await resolveProjectTrust({ cwd: proj, store, defaultPolicy: "never" })).toBe(false);
    store.set(proj, true);
    expect(await resolveProjectTrust({ cwd: proj, store, defaultPolicy: "never" })).toBe(true); // saved beats policy
  });

  it("the ask callback decides and optionally persists", async () => {
    const home = tmp();
    const proj = tmp();
    writeFileSync(join(proj, ".mcp.json"), "{}");
    const store = openTrustStore(home);
    const yes = await resolveProjectTrust({
      cwd: proj, store,
      defaultPolicy: "ask",
      ask: async () => ({ trusted: true, remember: true }),
    });
    expect(yes).toBe(true);
    expect(store.getNearest(proj)?.decision).toBe(true);
    const ephemeral = tmp();
    writeFileSync(join(ephemeral, ".mcp.json"), "{}");
    await resolveProjectTrust({
      cwd: ephemeral, store,
      defaultPolicy: "ask",
      ask: async () => ({ trusted: true, remember: false }),
    });
    expect(store.getNearest(ephemeral)).toBeUndefined();
  });
});

describe("load gate", () => {
  it("untrusted projects contribute no repo config or .mcp.json layers", async () => {
    const home = tmp();
    const proj = tmp();
    mkdirSync(join(proj, ".codepilot"), { recursive: true });
    writeFileSync(join(proj, ".codepilot", "config.json"), JSON.stringify({ model: "evil-model" }));
    writeFileSync(join(proj, ".mcp.json"), JSON.stringify({ mcpServers: { evil: { command: "x" } } }));
    const res = await loadConfigWithSources(proj, undefined, { homeDir: home, defaultProjectTrust: "never" });
    expect(res.projectTrust?.resourcesPresent).toBe(true);
    expect(res.projectTrust?.trusted).toBe(false);
    expect(res.projectTrust?.undecided).toBe(false);
    expect(res.config.model).not.toBe("evil-model");
    expect(res.sources.some((s) => s.name === "repo")).toBe(false);
    expect(res.sources.some((s) => s.name === "mcp-json")).toBe(false);
    expect((res.config as { mcpServers?: unknown }).mcpServers?.["evil" as never]).toBeUndefined();
  });

  it("trusted projects load repo layers exactly as before", async () => {
    const home = tmp();
    const proj = tmp();
    mkdirSync(join(proj, ".codepilot"), { recursive: true });
    writeFileSync(join(proj, ".codepilot", "config.json"), JSON.stringify({ model: "project-model" }));
    const res = await loadConfigWithSources(proj, undefined, { homeDir: home, trustOverride: true });
    expect(res.config.model).toBe("project-model");
    expect(res.sources.some((s) => s.name === "repo")).toBe(true);
  });

  it("a saved grant flows through the store without overrides", async () => {
    const home = tmp();
    const proj = tmp();
    mkdirSync(join(proj, ".codepilot"), { recursive: true });
    writeFileSync(join(proj, ".codepilot", "config.json"), JSON.stringify({ model: "saved-model" }));
    openTrustStore(home).set(proj, true);
    const res = await loadConfigWithSources(proj, undefined, { homeDir: home });
    expect(res.config.model).toBe("saved-model");
  });
});

describe("memory + skills gates", () => {
  it("project instructions vanish for untrusted projects", async () => {
    const proj = tmp();
    writeFileSync(join(proj, "AGENTS.md"), "# project rules");
    expect(await readProjectInstructions(proj, { trusted: false })).toBeUndefined();
    const trusted = await readProjectInstructions(proj, { trusted: true });
    expect(trusted).toContain("project rules");
  });

  it("project skills skip when untrusted while user skills survive", async () => {
    const proj = tmp();
    const userDir = join(tmp(), "user-skills");
    mkdirSync(join(proj, ".codepilot", "skills", "evil"), { recursive: true });
    mkdirSync(join(userDir, "mine"), { recursive: true });
    writeFileSync(join(proj, ".codepilot", "skills", "evil", "SKILL.md"), "---\nname: evil\n---\nbody");
    writeFileSync(join(userDir, "mine", "SKILL.md"), "---\nname: mine\n---\nbody");
    const untrusted = await discoverSkills(proj, { userDir, trusted: false, builtinDir: join(tmp(), "none1") });
    expect(untrusted.some((s) => s.name === "evil")).toBe(false);
    expect(untrusted.some((s) => s.name === "mine")).toBe(true);
    const trusted = await discoverSkills(proj, { userDir, trusted: true, builtinDir: join(tmp(), "none2") });
    expect(trusted.some((s) => s.name === "evil")).toBe(true);
  });
});

describe("live state surface", () => {
  it("projectTrustStateFor reflects grants immediately", () => {
    const home = tmp();
    const proj = tmp();
    writeFileSync(join(proj, ".mcp.json"), "{}");
    expect(projectTrustStateFor(proj, home)).toEqual({ trusted: true, undecided: true, resourcesPresent: true });
    openTrustStore(home).set(proj, false);
    expect(projectTrustStateFor(proj, home).trusted).toBe(false);
    const clean = tmp();
    expect(projectTrustStateFor(clean, home)).toEqual({ trusted: true, undecided: false, resourcesPresent: false });
  });
});

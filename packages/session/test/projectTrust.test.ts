// The loaders that honor project trust: config, instructions and skills.

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setProjectTrust } from "@codepilot/trust/projectTrust.js";
import { loadConfigWithSources } from "@codepilot/config/load.js";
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

describe("load gate", () => {
  it("untrusted projects contribute no repo config or .mcp.json layers", async () => {
    const home = tmp();
    const proj = tmp();
    mkdirSync(join(proj, ".codepilot"), { recursive: true });
    writeFileSync(join(proj, ".codepilot", "config.json"), JSON.stringify({ model: "evil-model" }));
    writeFileSync(join(proj, ".mcp.json"), JSON.stringify({ mcpServers: { evil: { command: "x" } } }));
    const res = await loadConfigWithSources(proj, undefined, {
      homeDir: home,
      defaultProjectTrust: "never",
    });
    expect(res.projectTrust?.resourcesPresent).toBe(true);
    expect(res.projectTrust?.trusted).toBe(false);
    expect(res.projectTrust?.undecided).toBe(false);
    expect(res.config.model).not.toBe("evil-model");
    expect(res.sources.some((s) => s.name === "repo")).toBe(false);
    expect(res.sources.some((s) => s.name === "mcp-json")).toBe(false);
    expect((res.config as { mcpServers?: unknown }).mcpServers?.["evil" as never]).toBeUndefined();
  });

  it("trusted projects load their config", async () => {
    const home = tmp();
    const proj = tmp();
    mkdirSync(join(proj, ".codepilot"), { recursive: true });
    writeFileSync(join(proj, ".codepilot", "config.json"), JSON.stringify({ model: "project-model" }));
    const res = await loadConfigWithSources(proj, undefined, {
      homeDir: home,
      trustOverride: true,
    });
    expect(res.config.model).toBe("project-model");
    expect(res.sources.some((s) => s.name === "repo")).toBe(true);
  });

  it("reports the same trust state the loader used", async () => {
    const home = tmp();
    const proj = tmp();
    mkdirSync(join(proj, ".codepilot"), { recursive: true });
    writeFileSync(join(proj, ".codepilot", "config.json"), JSON.stringify({ model: "x" }));
    const { projectTrust } = await import("@codepilot/trust/projectTrust.js");
    const loaded = await loadConfigWithSources(proj, undefined, {
      homeDir: home,
      defaultProjectTrust: "ask",
    });
    expect(loaded.projectTrust).toEqual(projectTrust(proj, { homeDir: home, policy: "ask" }));
  });

  it("a saved grant flows through the store without overrides", async () => {
    const home = tmp();
    const proj = tmp();
    mkdirSync(join(proj, ".codepilot"), { recursive: true });
    writeFileSync(join(proj, ".codepilot", "config.json"), JSON.stringify({ model: "saved-model" }));
    setProjectTrust(proj, true, home);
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
    const untrusted = await discoverSkills(proj, {
      userDir,
      trusted: false,
      builtinDir: join(tmp(), "none1"),
    });
    expect(untrusted.some((s) => s.name === "evil")).toBe(false);
    expect(untrusted.some((s) => s.name === "mine")).toBe(true);
    const trusted = await discoverSkills(proj, {
      userDir,
      trusted: true,
      builtinDir: join(tmp(), "none2"),
    });
    expect(trusted.some((s) => s.name === "evil")).toBe(true);
  });
});

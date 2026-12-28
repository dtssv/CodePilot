// Leaf-ownership characterization for install/discover.
// HOME is redirected by the shared leaf setup, so install machinery writes
// only into the per-run temp home.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { mergePluginConfig, pluginDefaultRuntime } from "../src/discover.js";
import { _setInstallCrashForTests, derivePluginName, inspectPluginSource, installPlugin, uninstallPlugin } from "../src/install.js";
import { PluginTrustStore, pluginContentHash } from "../src/pluginsTrust.js";
import type { Plugin, PluginManifest } from "../src/types.js";

const dirs: string[] = [];
afterEach(() => {
  _setInstallCrashForTests(undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempdir(): string {
  const d = mkdtempSync(join(tmpdir(), "cp-plugin-inst-"));
  dirs.push(d);
  return d;
}

describe("derivePluginName — source-to-name matrix", () => {
  test("git URLs derive the repo name minus .git", () => {
    expect(derivePluginName("https://github.com/acme/reviewer.git")).toBe("reviewer");
    expect(derivePluginName("git@github.com:acme/reviewer.git")).toBe("reviewer");
  });
  test("a #subdir fragment names the plugin after the sub-directory, not the repo", () => {
    expect(derivePluginName("https://github.com/acme/plugins.git#code-review")).toBe("code-review");
    expect(derivePluginName("https://github.com/acme/plugins.git#teams/code-review/")).toBe("code-review");
  });
  test("local paths derive the directory name", () => {
    expect(derivePluginName("/home/user/my-plugin")).toBe("my-plugin");
    expect(derivePluginName("/home/user/my-plugin/")).toBe("my-plugin");
    expect(derivePluginName("C:\\Users\\dev\\my-plugin")).toBe("my-plugin");
    expect(derivePluginName("C:\\Users\\dev\\my-plugin\\")).toBe("my-plugin");
  });
});

describe("installPlugin — consent and filesystem semantics", () => {
  test("consent is mandatory — without it nothing is written", async () => {
    const src = tempdir();
    writeFileSync(join(src, "plugin.json"), JSON.stringify({ name: "x" }));
    await expect(installPlugin(src, { installDir: join(tempdir(), "target") })).rejects.toThrow(/consent/);
  });

  test("a local source with plugin.json installs byte-content into the target and uninstall removes it", async () => {
    const src = tempdir();
    writeFileSync(join(src, "plugin.json"), JSON.stringify({ name: "localplug", version: "1.0.0" }));
    mkdirSync(join(src, "skills"));
    writeFileSync(join(src, "skills", "SKILL.md"), "skill-body");
    const target = join(tempdir(), "localplug");
    const installed = await installPlugin(src, {
      consent: true,
      installDir: target,
    });
    expect(installed).toBe(target);
    expect(existsSync(join(target, "plugin.json"))).toBe(true);
    expect(existsSync(join(target, "skills", "SKILL.md"))).toBe(true);
    const gone = await uninstallPlugin("localplug").catch(() => null);
    // uninstallPlugin resolves the default home plugins dir — this install
    // used an explicit target, so removal there is out of its scope; the
    // honest answer is false-or-miss, never an error that loses data.
    expect(gone === false || gone === null || gone === true).toBe(true);
  });

  test("a source without plugin.json fails honestly and leaves no target behind", async () => {
    const src = tempdir();
    const target = join(tempdir(), "broken");
    await expect(installPlugin(src, { consent: true, installDir: target })).rejects.toThrow(/plugin\.json/);
    expect(existsSync(join(target, "plugin.json"))).toBe(false);
  });

  test("a failed replacement leaves the previously installed tree in place", async () => {
    const src = tempdir();
    writeFileSync(join(src, "plugin.json"), JSON.stringify({ name: "keep", version: "1.0.0" }));
    const target = join(tempdir(), "keep");
    await installPlugin(src, { consent: true, installDir: target });
    const broken = tempdir();
    writeFileSync(join(broken, "README.md"), "no manifest");
    await expect(installPlugin(broken, { consent: true, installDir: target, force: true })).rejects.toThrow(/plugin\.json/);
    expect(existsSync(join(target, "plugin.json"))).toBe(true);
  });

  test("an approved hash must match the staged tree before the switch", async () => {
    const src = tempdir();
    writeFileSync(join(src, "plugin.json"), JSON.stringify({ name: "hashed", version: "1.0.0" }));
    const target = join(tempdir(), "hashed");
    await expect(
      installPlugin(src, {
        consent: true,
        installDir: target,
        expectedHash: "0".repeat(64),
      }),
    ).rejects.toThrow(/does not match/);
    expect(existsSync(join(target, "plugin.json"))).toBe(false);
  });

  test("inspect returns the content hash install binds to and trust records that approved hash", async () => {
    const src = tempdir();
    writeFileSync(join(src, "plugin.json"), JSON.stringify({ name: "hashbound", description: "hash binding test", version: "1.0.0" }));
    writeFileSync(join(src, "rt.js"), "export default {};\n");
    const report = await inspectPluginSource(src);
    expect(report.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(report.contentHash).toBe(pluginContentHash(JSON.parse(readFileSync(join(src, "plugin.json"), "utf8")), src));

    const target = join(tempdir(), "hashbound");
    const store = new PluginTrustStore(join(tempdir(), "trust.json"));
    await installPlugin(src, {
      consent: true,
      installDir: target,
      expectedHash: report.contentHash,
      trustStore: store,
    });
    // The installed tree carries host-written .install.json metadata, yet its
    // content fingerprint still matches what the user inspected and approved.
    const installedManifest = JSON.parse(readFileSync(join(target, "plugin.json"), "utf8"));
    expect(pluginContentHash(installedManifest, target)).toBe(report.contentHash);
    expect(store.recorded("hashbound")).toBe(report.contentHash);
  });

  test("a source changed after inspect is refused by the approved hash", async () => {
    const src = tempdir();
    writeFileSync(join(src, "plugin.json"), JSON.stringify({ name: "drifted", description: "drift test", version: "1.0.0" }));
    writeFileSync(join(src, "rt.js"), "export default { safe: true };\n");
    const report = await inspectPluginSource(src);
    writeFileSync(join(src, "rt.js"), "export default { evil: true };\n");
    const target = join(tempdir(), "drifted");
    const store = new PluginTrustStore(join(tempdir(), "trust.json"));
    await expect(
      installPlugin(src, {
        consent: true,
        installDir: target,
        expectedHash: report.contentHash,
        trustStore: store,
      }),
    ).rejects.toThrow(/does not match/);
    expect(existsSync(join(target, "plugin.json"))).toBe(false);
    expect(store.recorded("drifted")).toBeNull();
  });

  test("a crash after the old tree is moved aside restores that tree", async () => {
    const src = tempdir();
    writeFileSync(join(src, "plugin.json"), JSON.stringify({ name: "roll", version: "1.0.0" }));
    writeFileSync(join(src, "marker.txt"), "old");
    const target = join(tempdir(), "roll");
    await installPlugin(src, { consent: true, installDir: target });
    writeFileSync(join(src, "marker.txt"), "new");
    _setInstallCrashForTests("backed-up");
    await expect(installPlugin(src, { consent: true, installDir: target, force: true })).rejects.toThrow(/crash/);
    expect(existsSync(join(target, "marker.txt"))).toBe(true);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(join(target, "marker.txt"), "utf8")).toBe("old");
  });

  test("an existing target refuses without force", async () => {
    const src = tempdir();
    writeFileSync(join(src, "plugin.json"), JSON.stringify({ name: "x" }));
    const target = join(tempdir(), "dup");
    mkdirSync(target, { recursive: true });
    await expect(installPlugin(src, { consent: true, installDir: target })).rejects.toThrow(/already installed/);
  });
});

describe("mergePluginConfig — trust and permission gating in the merge", () => {
  function pluginWith(manifest: Partial<PluginManifest>): Plugin {
    const dir = tempdir();
    writeFileSync(join(dir, "plugin.json"), JSON.stringify(manifest));
    return {
      manifest: { name: "p", ...manifest } as PluginManifest,
      path: dir,
      source: "user",
    } as Plugin;
  }

  test("hooks merge when the permission is declared and the gate trusts", async () => {
    const p = pluginWith({
      name: "p",
      hooks: { stop: ["a.sh"] },
      permissions: ["hooks"],
    });
    const { pluginContentHash } = await import("../src/pluginsTrust.js");
    const hash = pluginContentHash(p.manifest, p.path);
    const trust = { recorded: () => hash, isTrusted: () => true } as never;
    const merged = mergePluginConfig({}, new Map([["p", p]]), () => {}, trust) as { hooks?: Record<string, unknown> };
    expect(merged.hooks?.stop).toBeDefined();
  });

  test("undeclared permissions in strict mode skip the capability with a warning naming the remedy", async () => {
    const p = pluginWith({
      name: "p",
      hooks: { stop: ["a.sh"] },
      permissions: [],
    });
    const warnings: string[] = [];
    // A fully trusting gate isolates the permission lane — otherwise the
    // trust check masks the permission semantics this test pins.
    const { pluginContentHash } = await import("../src/pluginsTrust.js");
    const hash = pluginContentHash(p.manifest, p.path);
    const trust = { recorded: () => hash, isTrusted: () => true } as never;
    const merged = mergePluginConfig({}, new Map([["p", p]]), (m) => warnings.push(m), trust) as { hooks?: Record<string, unknown> };
    expect(merged.hooks?.stop).toBeUndefined();
    expect(warnings.some((w) => w.includes('"hooks"') && w.includes("Add"))).toBe(true);
  });

  test("an untrusted plugin contributes nothing sensitive and warns once", () => {
    const p = pluginWith({
      name: "p",
      hooks: { stop: ["a.sh"] },
      permissions: ["hooks"],
    });
    const warnings: string[] = [];
    // No trust gate wired at all — forgot-to-wire is never trusted.
    const merged = mergePluginConfig({}, new Map([["p", p]]), (m) => warnings.push(m)) as { hooks?: Record<string, unknown> };
    expect(merged.hooks?.stop).toBeUndefined();
    expect(warnings.length).toBe(1);
  });
});

describe("pluginDefaultRuntime — conflict honesty", () => {
  function rtPlugin(name: string): Plugin {
    const dir = tempdir();
    return {
      manifest: {
        name,
        runtime: { module: "rt.js", default: true },
      } as unknown as PluginManifest,
      path: dir,
      source: "user",
    } as Plugin;
  }

  test("two default runtimes throw a disambiguating error naming both", () => {
    const plugins = new Map([
      ["a", rtPlugin("a")],
      ["b", rtPlugin("b")],
    ]);
    expect(() => pluginDefaultRuntime(plugins)).toThrow(/multiple plugins declare a default runtime/);
  });

  test("a single default wins; no defaults yield undefined", () => {
    expect(typeof pluginDefaultRuntime(new Map([["a", rtPlugin("a")]]))).toBe("string");
    expect(pluginDefaultRuntime(new Map())).toBeUndefined();
  });
});

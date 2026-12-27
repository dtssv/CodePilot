// Leaf-ownership characterization tests for the plugins package's pure
// decision modules. These pin existing behavior contracts in the leaf
// that owns them.
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { allowsCapability, untrustedPluginMessage } from "../src/gating.js";
import { validatePluginToolDef } from "../src/toolDefValidation.js";
import { pluginSensitiveTrusted, pluginDataPlaneCutOff, pluginPermissionReport } from "../src/capabilities.js";
import { pluginContentHash } from "../src/pluginsTrust.js";
import type { Plugin, PluginManifest, PluginTrustGate } from "../src/types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makePlugin(manifest: Partial<PluginManifest>, source: "project" | "user" = "user"): Plugin {
  const dir = mkdtempSync(join(tmpdir(), "cp-plugin-test-"));
  dirs.push(dir);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
  return {
    manifest: { name: "testplug", ...manifest } as PluginManifest,
    path: dir,
    source,
  } as Plugin;
}

function gate(behavior: { recorded?: string | null; trusted?: boolean }): PluginTrustGate {
  return {
    recorded: () => (behavior.recorded === undefined ? null : behavior.recorded),
    isTrusted: () => behavior.trusted ?? false,
  } as unknown as PluginTrustGate;
}

describe("toolDefValidation — provider wire constraints fail fast with attribution", () => {
  const validDef = {
    name: "good_tool",
    description: "does things",
    parameters: { type: "object" },
    execute: async () => "ok",
  };

  test("a well-formed definition produces zero problems", () => {
    expect(validatePluginToolDef(validDef as never, "p")).toEqual([]);
  });

  test("a missing name is an error and short-circuits further checks", () => {
    const problems = validatePluginToolDef({ name: "", execute: async () => "" } as never, "plug");
    expect(problems.length).toBe(1);
    expect(problems[0]?.severity).toBe("error");
    expect(problems[0]?.message).toContain('plugin "plug"');
  });

  test("wire-incompatible names are errors — spaces, dots, over-length", () => {
    for (const bad of ["has space", "has.dot", "x".repeat(65)]) {
      const problems = validatePluginToolDef({
        ...validDef,
        name: bad,
      } as never);
      expect(problems.some((p) => p.severity === "error" && p.message.includes("wire constraint"))).toBe(true);
    }
    // letters/digits/underscore/hyphen at exactly 64 chars pass
    expect(validatePluginToolDef({ ...validDef, name: "a".repeat(64) } as never)).toEqual([]);
  });

  test("a missing description is a warning, never an error — the tool stays registrable", () => {
    const problems = validatePluginToolDef({
      ...validDef,
      description: "",
    } as never);
    expect(problems.length).toBe(1);
    expect(problems[0]?.severity).toBe("warning");
  });

  test("non-object parameters schema is an error; non-object type is a warning", () => {
    const arr = validatePluginToolDef({ ...validDef, parameters: [] } as never);
    expect(arr.some((p) => p.severity === "error")).toBe(true);
    const wrongType = validatePluginToolDef({
      ...validDef,
      parameters: { type: "array" },
    } as never);
    expect(wrongType.some((p) => p.severity === "warning" && p.message.includes("top level"))).toBe(true);
    expect(wrongType.every((p) => p.severity !== "error")).toBe(true);
  });

  test("missing execute and unknown permission tiers are errors", () => {
    expect(validatePluginToolDef({ ...validDef, execute: undefined } as never).some((p) => p.severity === "error")).toBe(true);
    expect(
      validatePluginToolDef({ ...validDef, permission: "admin" } as never).some((p) => p.severity === "error" && p.message.includes("permission tier")),
    ).toBe(true);
    for (const tier of ["read", "write", "execute", "network"]) {
      expect(validatePluginToolDef({ ...validDef, permission: tier } as never)).toEqual([]);
    }
  });
});

describe("gating — capability permission matrix", () => {
  test("a manifest without a permissions array is denied sensitive capabilities in strict mode, allowed in legacy", () => {
    const m = { name: "x" } as PluginManifest;
    expect(allowsCapability(m, "hooks", true)).toBe(false);
    expect(allowsCapability(m, "hooks", false)).toBe(true);
  });

  test("declared permissions gate exactly — inclusion allows, exclusion denies", () => {
    const m = {
      name: "x",
      permissions: ["hooks"],
    } as unknown as PluginManifest;
    expect(allowsCapability(m, "hooks")).toBe(true);
    expect(allowsCapability(m, "mcp")).toBe(false);
  });

  test("untrusted messaging distinguishes project attribution and tamper states", () => {
    const project = makePlugin({ name: "p" }, "project");
    const neverApproved = gate({ recorded: null });
    const msg = untrustedPluginMessage(project, neverApproved);
    expect(msg).toContain("project plugin");
    expect(msg).toContain("not approved");
    const tampered = untrustedPluginMessage(makePlugin({ name: "p" }), gate({ recorded: "some-other-hash" }));
    expect(tampered).toContain("changed on disk");
    expect(tampered).not.toContain("project plugin");
  });
});

describe("capabilities — trust gate boundary", () => {
  test("no gate wired means not trusted — forgot-to-wire never shares a shape with deliberate ungating", () => {
    const p = makePlugin({ name: "x", hooks: { stop: "x.sh" } });
    expect(pluginSensitiveTrusted(p, undefined)).toBe(false);
  });

  test("sensitive content with a matching recorded hash is trusted; a mismatch is not", () => {
    const p = makePlugin({ name: "x", hooks: { stop: "x.sh" } });
    const hash = pluginContentHash(p.manifest, p.path);
    expect(pluginSensitiveTrusted(p, gate({ recorded: hash }))).toBe(true);
    expect(pluginSensitiveTrusted(p, gate({ recorded: "stale" }))).toBe(false);
  });

  test("project plugins require a recorded hash even when data-only — opening an untrusted repo must not run its code", () => {
    const p = makePlugin({ name: "x" }, "project");
    const hash = pluginContentHash(p.manifest, p.path);
    expect(pluginSensitiveTrusted(p, gate({ recorded: null, trusted: true }))).toBe(false);
    expect(pluginSensitiveTrusted(p, gate({ recorded: hash }))).toBe(true);
  });

  test("data-plane cutoff: only a recorded plugin whose content drifted is cut off", () => {
    const p = makePlugin({ name: "x" });
    const hash = pluginContentHash(p.manifest, p.path);
    expect(pluginDataPlaneCutOff(p, undefined)).toBe(false);
    expect(pluginDataPlaneCutOff(p, gate({ recorded: null }))).toBe(false);
    expect(pluginDataPlaneCutOff(p, gate({ recorded: "drifted" }))).toBe(true);
    expect(pluginDataPlaneCutOff(p, gate({ recorded: hash }))).toBe(false);
  });

  test("permission report: violations only when enforced, one per shipped capability", () => {
    const p = makePlugin({
      name: "x",
      hooks: { stop: "x.sh" },
      permissions: ["mcp"],
    });
    const report = pluginPermissionReport(p);
    expect(report.enforced).toBe(true);
    expect(report.used).toEqual(["hooks"]);
    expect(report.violations).toEqual(["hooks"]);
    const unenforced = pluginPermissionReport(makePlugin({ name: "y", hooks: { stop: "x.sh" } }));
    expect(unenforced.enforced).toBe(false);
    expect(unenforced.violations).toEqual([]);
  });
});

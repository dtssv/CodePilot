// Plugin userConfig: manifest schema validation, resolution semantics
// (user value wins when valid, declared default otherwise, stale config
// never crashes), and trust-hash coverage of the schema surface.

import { describe, expect, it } from "vitest";
import { parsePluginManifest } from "../src/manifestSchema.js";
import { applyPluginUserConfigWrite, resolvePluginUserConfig, validatePluginUserConfigValue } from "../src/userConfig.js";
import { pluginContentHash } from "../src/pluginsTrust.js";
import type { PluginManifest } from "../src/types.js";

function manifestWith(userConfig: unknown): string {
  return JSON.stringify({
    name: "p",
    description: "test plugin",
    version: "1.0.0",
    ...(userConfig !== undefined ? { userConfig } : {}),
  });
}

function manifest(fields: PluginManifest["userConfig"]): PluginManifest {
  return {
    name: "p",
    description: "d",
    version: "1.0.0",
    userConfig: fields,
  } as PluginManifest;
}

describe("manifest schema — userConfig", () => {
  it("accepts a well-formed schema with defaults and options", () => {
    const r = parsePluginManifest(
      manifestWith({
        region: {
          type: "string",
          title: "Region",
          options: ["us", "eu"],
          default: "us",
        },
        retries: { type: "number", default: 3 },
        verbose: { type: "boolean" },
      }),
    );
    expect(r.ok).toBe(true);
  });

  it("rejects a default of the wrong type", () => {
    const r = parsePluginManifest(
      manifestWith({
        retries: { type: "number", default: "three" },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("default");
  });

  it("rejects options on a non-string field", () => {
    const r = parsePluginManifest(
      manifestWith({
        level: { type: "number", options: ["1", "2"] },
      }),
    );
    expect(r.ok).toBe(false);
  });

  it("rejects a default outside the declared options", () => {
    const r = parsePluginManifest(
      manifestWith({
        region: { type: "string", options: ["us", "eu"], default: "apac" },
      }),
    );
    expect(r.ok).toBe(false);
  });

  it("rejects keys that are not identifiers", () => {
    const r = parsePluginManifest(
      manifestWith({
        "1bad key!": { type: "string" },
      }),
    );
    expect(r.ok).toBe(false);
  });
});

describe("resolvePluginUserConfig", () => {
  const schema = manifest({
    region: { type: "string", options: ["us", "eu"], default: "us" },
    retries: { type: "number", default: 3 },
    verbose: { type: "boolean" },
    label: { type: "string" },
  });

  it("yields declared defaults when no user values exist", () => {
    expect(resolvePluginUserConfig(schema, undefined)).toEqual({
      region: "us",
      retries: 3,
    });
  });

  it("valid user values win over defaults", () => {
    expect(
      resolvePluginUserConfig(schema, {
        region: "eu",
        retries: 5,
        verbose: true,
      }),
    ).toEqual({
      region: "eu",
      retries: 5,
      verbose: true,
    });
  });

  it("type mismatches fall back to the default — hand-edited config must not crash", () => {
    expect(resolvePluginUserConfig(schema, { retries: "five" as never })).toEqual({ region: "us", retries: 3 });
  });

  it("a string outside its options falls back to the default", () => {
    expect(resolvePluginUserConfig(schema, { region: "apac" })).toEqual({
      region: "us",
      retries: 3,
    });
  });

  it("undeclared user keys drop away", () => {
    const out = resolvePluginUserConfig(schema, {
      stale: "x" as never,
      region: "eu",
    });
    expect(out).toEqual({ region: "eu", retries: 3 });
    expect("stale" in out).toBe(false);
  });

  it("a key with neither valid value nor default is absent", () => {
    const out = resolvePluginUserConfig(schema, undefined);
    expect("verbose" in out).toBe(false);
    expect("label" in out).toBe(false);
  });

  it("no schema means no values regardless of user config", () => {
    expect(resolvePluginUserConfig(manifest(undefined), { anything: 1 })).toEqual({});
  });
});

describe("userConfig trust-hash coverage", () => {
  it("changing the schema changes the content hash", () => {
    const before = manifest({ region: { type: "string", default: "us" } });
    const after = manifest({ region: { type: "string", default: "eu" } });
    expect(pluginContentHash(before)).not.toBe(pluginContentHash(after));
  });

  it("plugins without userConfig keep a stable hash regardless of the feature existing", () => {
    const plain = manifest(undefined);
    const hash1 = pluginContentHash(plain);
    const hash2 = pluginContentHash({ ...plain });
    expect(hash1).toBe(hash2);
  });
});

describe("validatePluginUserConfigValue", () => {
  it("accepts a value of the declared type", () => {
    expect(validatePluginUserConfigValue({ type: "string" }, "region", "us")).toBeNull();
    expect(validatePluginUserConfigValue({ type: "number" }, "limit", 5)).toBeNull();
    expect(validatePluginUserConfigValue({ type: "boolean" }, "verbose", false)).toBeNull();
  });

  it("rejects a type mismatch with a named error", () => {
    const err = validatePluginUserConfigValue({ type: "number" }, "limit", "five");
    expect(err).toContain("limit");
    expect(err).toContain("number");
  });

  it("rejects a string outside the declared options", () => {
    const err = validatePluginUserConfigValue({ type: "string", options: ["us", "eu"] }, "region", "apac");
    expect(err).toContain("us");
    expect(err).toContain("eu");
  });

  it("accepts a string inside the declared options", () => {
    expect(validatePluginUserConfigValue({ type: "string", options: ["us", "eu"] }, "region", "eu")).toBeNull();
  });
});

describe("applyPluginUserConfigWrite", () => {
  it("writes a value into the plugin namespace without touching other plugins", () => {
    const raw: Record<string, unknown> = {
      pluginConfig: { other: { keep: 1 } },
    };
    applyPluginUserConfigWrite(raw, "mine", "region", "eu");
    const pc = raw.pluginConfig as Record<string, Record<string, unknown>>;
    expect(pc.mine).toEqual({ region: "eu" });
    expect(pc.other).toEqual({ keep: 1 });
  });

  it("null deletes the key and cleans up hollow namespaces", () => {
    const raw: Record<string, unknown> = {
      pluginConfig: { mine: { region: "eu" } },
    };
    applyPluginUserConfigWrite(raw, "mine", "region", null);
    expect(raw.pluginConfig).toBeUndefined();
  });

  it("resetting one of several keys keeps the rest", () => {
    const raw: Record<string, unknown> = {
      pluginConfig: { mine: { a: 1, b: 2 } },
    };
    applyPluginUserConfigWrite(raw, "mine", "a", null);
    expect((raw.pluginConfig as Record<string, Record<string, unknown>>).mine).toEqual({ b: 2 });
  });

  it("writing one plugin leaves every other plugin's values untouched", () => {
    const prior = { keep: true };
    const raw: Record<string, unknown> = { pluginConfig: { other: prior } };
    applyPluginUserConfigWrite(raw, "mine", "x", 1);
    expect(prior).toEqual({ keep: true });
    expect((raw.pluginConfig as Record<string, Record<string, unknown>>).other).toEqual({ keep: true });
  });
});

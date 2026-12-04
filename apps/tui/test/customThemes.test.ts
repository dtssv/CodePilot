// User-authored JSON themes (~/.codepilot/themes/*.json): strict validation,
// fail-soft loading, builtin-shadow rejection, dynamic registry.

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  listThemeNames,
  loadCustomThemes,
  parseCustomTheme,
  registerCustomThemes,
  resolveTheme,
  themeLabel,
  THEMES,
} from "../src/ui/themes.js";

const VALID = {
  accent: "#ff0000",
  accentStrong: "#cc0000",
  info: "#0000ff",
  add: "#00ff00",
  remove: "#ff00ff",
  warn: "#ffff00",
  faint: "#888888",
  edge: "#333333",
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cp-themes-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  // Reset the mutable registry so tests do not leak into each other.
  registerCustomThemes(join(dir, "nonexistent"));
});

describe("parseCustomTheme validation", () => {
  it("accepts a valid 8-base-colour definition and derives semantics", () => {
    const r = parseCustomTheme(JSON.stringify(VALID));
    expect("palette" in r && r.palette.accent).toBe("#ff0000");
    // Derivation fills semantic roles the file did not specify.
    expect("palette" in r && r.palette.textMuted).toMatch(/^#/);
    expect("palette" in r && r.palette.success).toBe("#00ff00");
  });

  it("accepts semantic overrides when hex", () => {
    const r = parseCustomTheme(JSON.stringify({ ...VALID, surface: "#111111" }));
    expect("palette" in r && r.palette.surface).toBe("#111111");
  });

  it("rejects missing base tokens, non-hex colours, unknown keys, non-objects", () => {
    const missing = { ...VALID } as Record<string, unknown>;
    delete missing.accent;
    expect(parseCustomTheme(JSON.stringify(missing))).toHaveProperty("error");
    expect(parseCustomTheme(JSON.stringify({ ...VALID, accent: "red" }))).toHaveProperty("error");
    expect(parseCustomTheme(JSON.stringify({ ...VALID, bogus: "#fff" }))).toHaveProperty("error");
    expect(parseCustomTheme('"just a string"')).toHaveProperty("error");
    expect(parseCustomTheme("{not json")).toHaveProperty("error");
  });
});

describe("loadCustomThemes + registry", () => {
  it("loads valid files, skips invalid with reasons, never throws", () => {
    writeFileSync(join(dir, "mine.json"), JSON.stringify(VALID));
    writeFileSync(join(dir, "broken.json"), "{nope");
    writeFileSync(join(dir, "nord.json"), JSON.stringify(VALID)); // shadows built-in
    const result = loadCustomThemes(dir);
    expect(result.themes.has("mine")).toBe(true);
    expect(result.errors).toHaveLength(2);
    expect(result.errors.map((e) => e.file).sort()).toEqual(["broken.json", "nord.json"]);
  });

  it("missing directory reads as zero themes, zero errors", () => {
    const result = loadCustomThemes(join(dir, "does-not-exist"));
    expect(result.themes.size).toBe(0);
    expect(result.errors).toHaveLength(0);
  });

  it("registered customs appear in listThemeNames and resolve correctly", () => {
    writeFileSync(join(dir, "mine.json"), JSON.stringify(VALID));
    registerCustomThemes(dir);
    expect(listThemeNames()).toContain("mine");
    expect(resolveTheme("mine").accent).toBe("#ff0000");
    expect(themeLabel("mine")).toBe("mine");
    // Unknown names fall back to default rather than crashing.
    expect(resolveTheme("deleted-theme")).toBe(THEMES.default);
    // Built-ins unchanged.
    expect(resolveTheme("nord")).toBe(THEMES.nord);
  });
});

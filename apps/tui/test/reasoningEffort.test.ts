import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  loadDefaultReasoningPref,
  loadReasoningPref,
  loadReasoningPrefChoice,
  loadReasoningPrefs,
  reasoningChoiceLabel,
  saveDefaultReasoningPref,
  saveReasoningPref,
} from "../src/ui/reasoningPref.js";

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cp-reasoning-"));
  path = join(dir, "tui-reasoning.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("TUI reasoning-effort persistence", () => {
  it("round-trips one model's intensity keyed by provider", () => {
    saveReasoningPref("gpt-5", "openai", "high", path);
    expect(loadReasoningPref("gpt-5", "openai", path)).toBe("high");
    // A different provider id is a different slot.
    expect(loadReasoningPref("gpt-5", "gateway", path)).toBe("off");
  });

  it("keys provider-less models under `_`", () => {
    saveReasoningPref("claude-sonnet-4-5", undefined, "low", path);
    expect(loadReasoningPrefs(path)).toEqual({ "_::claude-sonnet-4-5": "low" });
  });

  it("clearing an entry falls back to off", () => {
    saveReasoningPref("o3", "openai", "medium", path);
    saveReasoningPref("o3", "openai", undefined, path);
    expect(loadReasoningPref("o3", "openai", path)).toBe("off");
  });

  it("reads a missing or corrupt file as empty", () => {
    expect(loadReasoningPrefs(path)).toEqual({});
    writeFileSync(path, "{not json", "utf-8");
    expect(loadReasoningPrefs(path)).toEqual({});
    expect(loadReasoningPref("gpt-5", "openai", path)).toBe("off");
  });

  it("drops unknown values instead of trusting them", () => {
    writeFileSync(path, JSON.stringify({ "_::m": "ultra", "_::n": "high" }), "utf-8");
    expect(loadReasoningPrefs(path)).toEqual({ "_::n": "high" });
  });

  it("labels the tiers the way the picker shows them", () => {
    expect(reasoningChoiceLabel("off")).toBe("think off");
    expect(reasoningChoiceLabel("high")).toBe("think high");
  });

  it("keeps every level core knows, not just low/medium/high", () => {
    for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
      saveReasoningPref("m", "p", level, path);
      expect(loadReasoningPref("m", "p", path)).toBe(level);
    }
  });

  it("follows the default when a model has no entry of its own", () => {
    saveDefaultReasoningPref("high", path);
    expect(loadReasoningPrefChoice("m", "p", path)).toBeUndefined();
    expect(loadReasoningPref("m", "p", path)).toBe("high");
  });

  it("lets a model override the default, including pinning it off", () => {
    saveDefaultReasoningPref("high", path);
    saveReasoningPref("pinned", "p", "minimal", path);
    saveReasoningPref("silent", "p", "off", path);
    expect(loadReasoningPref("pinned", "p", path)).toBe("minimal");
    expect(loadReasoningPref("silent", "p", path)).toBe("off");
    expect(loadReasoningPref("other", "p", path)).toBe("high");
  });

  it("dropping an override hands the model back to the default", () => {
    saveDefaultReasoningPref("medium", path);
    saveReasoningPref("m", "p", "max", path);
    saveReasoningPref("m", "p", undefined, path);
    expect(loadReasoningPrefChoice("m", "p", path)).toBeUndefined();
    expect(loadReasoningPref("m", "p", path)).toBe("medium");
  });

  it("keeps the default out of the per-model map and survives a corrupt file", () => {
    saveDefaultReasoningPref("low", path);
    saveReasoningPref("m", "p", "high", path);
    expect(loadReasoningPrefs(path)).toEqual({ "p::m": "high" });
    writeFileSync(path, "{not json", "utf-8");
    expect(loadDefaultReasoningPref(path)).toBeUndefined();
    expect(loadReasoningPref("m", "p", path)).toBe("off");
  });
});

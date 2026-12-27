// Configurable keybindings: chord parsing, ink input matching,
// override resolution semantics (replace/unbind/warn), fail-soft config load,
// and the help-panel display reflecting resolved bindings.

import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  displayKeys,
  loadKeybindingOverrides,
  matchesBinding,
  matchesChord,
  parseChord,
  resetKeybindingsForTests,
  resolveKeybindings,
} from "../src/ui/keymap.js";

describe("parseChord grammar", () => {
  it("parses modifiers and named keys", () => {
    expect(parseChord("ctrl+c")).toEqual({
      ctrl: true,
      shift: false,
      alt: false,
      key: "c",
    });
    expect(parseChord("shift+enter")?.key).toBe("enter");
    expect(parseChord("ctrl+shift+tab")?.shift).toBe(true);
    expect(parseChord("escape")).not.toBeNull();
    expect(parseChord("/")?.key).toBe("/");
  });

  it("rejects malformed chords", () => {
    expect(parseChord("")).toBeNull();
    expect(parseChord("ctrl+")).toBeNull();
    expect(parseChord("ctrl+hyper+x")).toBeNull();
    expect(parseChord("notakey")).toBeNull();
    expect(parseChord("ctrl+ctrl")).toBeNull();
  });
});

describe("matchesChord", () => {
  it("ctrl+- matches the bare 0x1f byte — the legacy undo chord", () => {
    // ctrl+-/ctrl+/ctrl+_ all arrive as \x1f with no ctrl
    // flag in legacy encoding; plain "-" typing must not fire it.
    expect(matchesChord("\x1f", {}, "ctrl+-")).toBe(true);
    expect(matchesChord("-", {}, "ctrl+-")).toBe(false);
    expect(matchesChord("\x1f", { ctrl: true }, "ctrl+-")).toBe(true);
  });

  it("ctrl+j matches the bare LF byte — the legacy newline fallback", () => {
    // ctrl+j arrives as \n with no ctrl flag in legacy encoding; enter (\r)
    // must NOT fire it, and \n must NOT be treated as plain j typing.
    expect(matchesChord("\n", {}, "ctrl+j")).toBe(true);
    expect(matchesChord("\r", { return: true }, "ctrl+j")).toBe(false);
    expect(matchesChord("j", {}, "ctrl+j")).toBe(false);
    expect(matchesChord("\n", {}, "j")).toBe(false);
  });

  it("ctrl must match exactly — no firing on plain keys, no firing on extra ctrl", () => {
    expect(matchesChord("c", { ctrl: true }, "ctrl+c")).toBe(true);
    expect(matchesChord("c", {}, "ctrl+c")).toBe(false);
    expect(matchesChord("c", { ctrl: true }, "c")).toBe(false);
  });

  it("shift+enter matches return+shift; plain enter does not fire it", () => {
    expect(matchesChord("", { return: true, shift: true }, "shift+enter")).toBe(true);
    expect(matchesChord("", { return: true }, "shift+enter")).toBe(false);
    expect(matchesChord("", { return: true, shift: true }, "enter")).toBe(false);
  });

  it("named keys match their ink flags", () => {
    expect(matchesChord("", { tab: true, shift: true }, "shift+tab")).toBe(true);
    expect(matchesChord("", { upArrow: true }, "up")).toBe(true);
    expect(matchesChord("", { escape: true }, "esc")).toBe(true);
    expect(matchesChord(" ", {}, "space")).toBe(true);
  });

  it("plain letters match input exactly (no ctrl leak-through)", () => {
    expect(matchesChord("/", {}, "/")).toBe(true);
    expect(matchesChord("/", { ctrl: true }, "/")).toBe(false);
  });
});

describe("resolveKeybindings", () => {
  it("defaults pass through untouched with empty overrides", () => {
    const { bindings, warnings } = resolveKeybindings({});
    expect(bindings.get("session.interrupt")).toEqual(["ctrl+c"]);
    expect(warnings).toEqual([]);
  });

  it("an override replaces the default chord set", () => {
    const { bindings } = resolveKeybindings({ "session.interrupt": "ctrl+x" });
    expect(bindings.get("session.interrupt")).toEqual(["ctrl+x"]);
  });

  it("an empty array unbinds the action", () => {
    const { bindings } = resolveKeybindings({ "prompt.externalEditor": [] });
    expect(bindings.get("prompt.externalEditor")).toEqual([]);
  });

  it("unknown ids and malformed chords warn and are skipped", () => {
    const { bindings, warnings } = resolveKeybindings({
      "no.such.action": "ctrl+z",
      "session.interrupt": "ctrl+hyper+banana",
    });
    expect(warnings.some((w) => w.includes("unknown keybinding id"))).toBe(true);
    expect(warnings.some((w) => w.includes("malformed chord"))).toBe(true);
    // The malformed override must not clobber the default.
    expect(bindings.get("session.interrupt")).toEqual(["ctrl+c"]);
    expect(bindings.has("no.such.action")).toBe(false);
  });
});

describe("loadKeybindingOverrides", () => {
  const dir = mkdtempSync(join(tmpdir(), "kb-test-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("missing file means no overrides", () => {
    expect(loadKeybindingOverrides(join(dir, "nope.json")).overrides).toEqual({});
  });

  it("bad json and non-object configs warn and are ignored", () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ not json");
    expect(loadKeybindingOverrides(bad).warnings.length).toBe(1);
    const arr = join(dir, "arr.json");
    writeFileSync(arr, "[1,2]");
    expect(loadKeybindingOverrides(arr).warnings[0]).toContain("must be an object");
  });

  it("a valid file round-trips into resolution", () => {
    const good = join(dir, "good.json");
    writeFileSync(good, JSON.stringify({ "session.cycleMode": "ctrl+m" }));
    const { overrides } = loadKeybindingOverrides(good);
    const { bindings } = resolveKeybindings(overrides);
    expect(bindings.get("session.cycleMode")).toEqual(["ctrl+m"]);
  });
});

describe("display + binding integration", () => {
  it("displayKeys formats chords for the help panel", () => {
    resetKeybindingsForTests();
    expect(displayKeys("session.interrupt")).toBe("Ctrl+C");
    expect(displayKeys("transcript.move")).toContain("Up");
  });

  it("matchesBinding fires on the resolved chord", () => {
    resetKeybindingsForTests();
    expect(matchesBinding("session.interrupt", "c", { ctrl: true })).toBe(true);
    expect(matchesBinding("session.interrupt", "c", {})).toBe(false);
  });
});

describe("paste-image chords at the ink input layer", () => {
  // ink strips the ESC prefix of meta sequences and passes ctrl chords as the
  // keypress name, so both chords reach handlers as input "v" — distinguished
  // only by the modifier flags.
  it("matches alt+v with the meta flag", async () => {
    const { matchesChord } = await import("../src/ui/keymap.js");
    expect(matchesChord("v", { meta: true } as never, "alt+v")).toBe(true);
  });

  it("matches ctrl+v with the ctrl flag", async () => {
    const { matchesChord } = await import("../src/ui/keymap.js");
    expect(matchesChord("v", { ctrl: true } as never, "ctrl+v")).toBe(true);
  });

  it("does not fire alt+v for a bare v keystroke", async () => {
    const { matchesChord } = await import("../src/ui/keymap.js");
    expect(matchesChord("v", {} as never, "alt+v")).toBe(false);
  });

  it("does not cross-fire ctrl+v into the alt+v chord", async () => {
    const { matchesChord } = await import("../src/ui/keymap.js");
    expect(matchesChord("v", { ctrl: true } as never, "alt+v")).toBe(false);
  });
});

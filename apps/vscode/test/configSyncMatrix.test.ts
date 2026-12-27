// Branch-matrix tests for the IDE↔user-config two-way bridge: read corruption
// tolerance, write round-trips, and the push/pull change-detection arms. The
// CODEPILOT_CONFIG_PATH override keeps every write inside temp fixtures.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUserConfig, writeUserConfig, pullCodepilotConfigIntoIde, pushIdeSettingToCodepilot } from "../src/configSync.js";
import { __resetConfig, __setConfig } from "./__mocks__/vscode.js";

let dir: string;
let backup: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cpcs-"));
  backup = process.env.CODEPILOT_CONFIG_PATH;
  process.env.CODEPILOT_CONFIG_PATH = join(dir, "config.json");
  __resetConfig();
});

afterEach(() => {
  if (backup === undefined) delete process.env.CODEPILOT_CONFIG_PATH;
  else process.env.CODEPILOT_CONFIG_PATH = backup;
  rmSync(dir, { recursive: true, force: true });
});

describe("readUserConfig tolerance matrix", () => {
  it("missing file yields an empty object", () => {
    expect(readUserConfig()).toEqual({});
  });

  it("corrupt JSON yields an empty object instead of throwing", () => {
    writeFileSync(join(dir, "config.json"), "{oops", "utf8");
    expect(readUserConfig()).toEqual({});
  });

  it("arrays and scalars are not objects — empty object", () => {
    writeFileSync(join(dir, "config.json"), "[1,2]", "utf8");
    expect(readUserConfig()).toEqual({});
    writeFileSync(join(dir, "config.json"), '"str"', "utf8");
    expect(readUserConfig()).toEqual({});
  });

  it("a valid object round-trips", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ model: "m1" }), "utf8");
    expect(readUserConfig()).toEqual({ model: "m1" });
  });
});

describe("writeUserConfig", () => {
  it("creates missing parent directories and writes parseable JSON", () => {
    const nested = join(dir, "deep");
    process.env.CODEPILOT_CONFIG_PATH = join(nested, "config.json");
    writeUserConfig({ provider: "p" });
    expect(JSON.parse(readFileSync(join(nested, "config.json"), "utf8"))).toEqual({ provider: "p" });
  });
});

describe("pullCodepilotConfigIntoIde matrix", () => {
  it("mirrors only the sync keys present in the user config", async () => {
    writeUserConfig({
      model: "m2",
      permissionMode: "yolo",
      other: "untouched",
    });
    await pullCodepilotConfigIntoIde();
    const { workspace } = await import("./__mocks__/vscode.js");
    expect(workspace.getConfiguration().get("codepilot.model")).toBe("m2");
    expect(workspace.getConfiguration().get("codepilot.permissionMode")).toBe("yolo");
    expect(workspace.getConfiguration().get("codepilot.other")).toBeUndefined();
  });

  it("skips keys already equal in the IDE and null/undefined config values", async () => {
    __setConfig("codepilot.model", "same");
    writeUserConfig({ model: "same", provider: null });
    await pullCodepilotConfigIntoIde();
    const { workspace } = await import("./__mocks__/vscode.js");
    expect(workspace.getConfiguration().get("codepilot.provider")).toBeUndefined();
  });
});

describe("pushIdeSettingToCodepilot matrix", () => {
  function eventFor(section: string) {
    return {
      affectsConfiguration: (s: string) => section === s || section.startsWith(`${s}.`),
    };
  }

  it("writes only when a synced key actually changed", () => {
    __setConfig("codepilot.model", "fresh");
    pushIdeSettingToCodepilot(eventFor("codepilot.model") as never);
    expect(readUserConfig().model).toBe("fresh");
  });

  it("unrelated configuration sections write nothing", () => {
    __setConfig("codepilot.model", "fresh");
    pushIdeSettingToCodepilot(eventFor("editor.fontSize") as never);
    expect(readUserConfig()).toEqual({});
  });

  it("unchanged values do not rewrite the file", () => {
    writeUserConfig({ model: "same" });
    __setConfig("codepilot.model", "same");
    const before = readFileSync(join(dir, "config.json"), "utf8");
    pushIdeSettingToCodepilot(eventFor("codepilot.model") as never);
    expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(before);
  });

  it("preserves non-synced user config keys on write", () => {
    writeUserConfig({ theme: "nord" });
    __setConfig("codepilot.agentMode", "explore");
    pushIdeSettingToCodepilot(eventFor("codepilot.agentMode") as never);
    const cfg = readUserConfig();
    expect(cfg.agentMode).toBe("explore");
    expect(cfg.theme).toBe("nord");
  });
});

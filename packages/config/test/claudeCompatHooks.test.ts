// .claude/settings.json hooks adapter acceptance: a real-world-shaped
// .claude/settings.json config must work unmodified for the equivalent
// subset, and everything outside that subset must be loudly refused — never
// silently half-mapped.

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadClaudeCompatHooks, mapClaudeSettingsHooks } from "@codepilot/hooks/claudeCompatHooks.js";
import { loadConfigWithSources } from "../src/load.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "compat-hooks-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const TYPICAL_COMPAT_CONFIG = {
  hooks: {
    PreToolUse: [
      {
        matcher: "Bash",
        hooks: [{ type: "command", command: "sh scripts/check.sh", timeout: 30 }],
      },
    ],
    PostToolUse: [
      {
        matcher: "Write|Edit",
        hooks: [{ type: "command", command: "prettier --write ." }],
      },
    ],
    SessionStart: [
      {
        hooks: [
          {
            type: "http",
            url: "https://example.com/hook",
            headers: { Authorization: "x" },
          },
        ],
      },
    ],
  },
};

describe("claude settings hooks adapter", () => {
  it("maps a typical settings-file config: command/http types, matcher rewrite, seconds→ms", () => {
    const r = mapClaudeSettingsHooks(TYPICAL_COMPAT_CONFIG, "test");
    expect(r.warnings).toEqual([]);
    expect(r.mapped).toBe(3);
    // Source tool names rewritten to CP names inside the matcher regex.
    expect(r.hooks.PreToolUse![0]).toMatchObject({
      matcher: "bash",
      command: "sh scripts/check.sh",
      timeout: 30_000,
    });
    expect(r.hooks.PostToolUse![0].matcher).toBe("write_file|edit_file");
    expect(r.hooks.SessionStart![0]).toMatchObject({
      http: "https://example.com/hook",
      httpHeaders: { Authorization: "x" },
    });
  });

  it("refuses format-only features explicitly: async/if/once/shell", () => {
    const r = mapClaudeSettingsHooks(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: "x", async: true }],
            },
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  command: "y",
                  if: "Bash(git *)",
                  once: true,
                },
              ],
            },
          ],
        },
      },
      "test",
    );
    expect(r.mapped).toBe(0);
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings[0]).toMatch(/async/);
    expect(r.warnings[1]).toMatch(/if conditions/);
  });

  it("refuses events with no CP counterpart instead of dropping silently", () => {
    const r = mapClaudeSettingsHooks(
      {
        hooks: {
          StopFailure: [{ hooks: [{ type: "command", command: "x" }] }],
          ConfigChange: [{ hooks: [{ type: "command", command: "y" }] }],
        },
      },
      "test",
    );
    expect(r.mapped).toBe(0);
    expect(r.warnings).toHaveLength(2);
    expect(r.warnings[0]).toMatch(/StopFailure has no CP counterpart/);
  });

  it("refuses prompt hooks — the $ARGUMENTS protocol has no CP equivalent", () => {
    const r = mapClaudeSettingsHooks(
      {
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "prompt", prompt: "check $ARGUMENTS" }] }],
        },
      },
      "test",
    );
    expect(r.mapped).toBe(0);
    expect(r.warnings[0]).toMatch(/prompt hook/);
  });

  it("project settings load only for trusted projects; user settings always load", () => {
    const proj = join(dir, "proj");
    mkdirSync(join(proj, ".claude"), { recursive: true });
    writeFileSync(join(proj, ".claude", "settings.json"), JSON.stringify(TYPICAL_COMPAT_CONFIG));
    const home = join(dir, "home");
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: "command", command: "echo done" }] }],
        },
      }),
    );

    const trusted = loadClaudeCompatHooks(proj, {
      projectTrusted: true,
      homeDir: home,
    });
    expect(trusted.mapped).toBe(4); // 3 project + 1 user
    const untrusted = loadClaudeCompatHooks(proj, {
      projectTrusted: false,
      homeDir: home,
    });
    expect(untrusted.mapped).toBe(1); // user only — the repo may not inject hooks
    expect(untrusted.hooks.Stop).toHaveLength(1);
  });

  it("end-to-end: loadConfigWithSources surfaces compat hooks with provenance", async () => {
    const proj = join(dir, "proj2");
    mkdirSync(join(proj, ".claude"), { recursive: true });
    mkdirSync(join(proj, ".codepilot"), { recursive: true });
    writeFileSync(join(proj, ".claude", "settings.json"), JSON.stringify(TYPICAL_COMPAT_CONFIG));
    const home = join(dir, "home2");
    mkdirSync(home, { recursive: true });
    const { config } = await loadConfigWithSources(proj, {}, { homeDir: home, trustOverride: true });
    const hooks = config.hooks as Record<string, Array<Record<string, unknown>>> | undefined;
    expect(hooks?.PreToolUse).toHaveLength(1);
    expect(hooks!.PreToolUse![0]).toMatchObject({
      matcher: "bash",
      command: "sh scripts/check.sh",
      provenance: { kind: "config", layer: "claude-compat" },
    });
  });

  it("native CP hooks keep their order ahead of compat entries", async () => {
    const proj = join(dir, "proj3");
    mkdirSync(join(proj, ".claude"), { recursive: true });
    mkdirSync(join(proj, ".codepilot"), { recursive: true });
    writeFileSync(join(proj, ".claude", "settings.json"), JSON.stringify(TYPICAL_COMPAT_CONFIG));
    writeFileSync(
      join(proj, ".codepilot", "config.json"),
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: "grep", command: "native-first" }] },
      }),
    );
    const home = join(dir, "home3");
    mkdirSync(home, { recursive: true });
    const { config } = await loadConfigWithSources(proj, {}, { homeDir: home, trustOverride: true });
    const entries = (config.hooks as Record<string, Array<{ command?: string }>>).PreToolUse!;
    expect(entries).toHaveLength(2);
    expect(entries[0]!.command).toBe("native-first");
    expect(entries[1]!.command).toBe("sh scripts/check.sh");
  });
});

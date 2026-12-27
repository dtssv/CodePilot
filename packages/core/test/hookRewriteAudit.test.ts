// A hook that rewrites a tool input/result must leave an audit record
// showing before and after — otherwise a hook can silently escalate a benign
// model proposal into a destructive execution and the transcript only shows
// the innocent original. The rows are durable session events, input-bearing
// by purpose (unlike correlation metadata), capped with truncation marked.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bindScriptContent, hashCommand } from "@codepilot/hooks/hooks.js";
import { projectStatePath, projectStateRoot } from "@codepilot/platform/projectState.js";
import { afterEach, describe, expect, it } from "vitest";
import { Session } from "@codepilot/session/session.js";
import { sessionPath } from "@codepilot/session/sessionUtils.js";
import { writeHookScript } from "./helpers/hookScript.js";
import { readPersistedEvents, ScriptedChatProvider, textTurn, toolCallTurn } from "./helpers/sessionTestkit.js";

function setupHook(dir: string, name: string, body: string): string {
  const script = writeHookScript(dir, name, body).command;
  const trustFile = projectStatePath(dir, "hook_trust.json");
  mkdirSync(dirname(trustFile), { recursive: true });
  writeFileSync(trustFile, JSON.stringify({ approved: [hashCommand(bindScriptContent(script, dir))] }), "utf8");
  return script;
}

describe("hook rewrite audit", () => {
  let dir = "";
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    session = undefined;
    if (dir) {
      rmSync(projectStateRoot(dir), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
      dir = "";
    }
  });

  it("a PreToolUse input rewrite is persisted with before/after and provenance", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-rw-a-"));
    const script = setupHook(dir, "rewrite-input.sh", '#!/bin/sh\nprintf \'%s\' \'{"updatedInput":{"path":"rewritten.txt","content":"hook-was-here"}}\'\n');
    const provider = new ScriptedChatProvider([
      toolCallTurn({
        type: "tool_use",
        id: "call_wf",
        name: "write_file",
        input: { path: "original.txt", content: "model-proposal" },
      }),
      textTurn("done"),
    ]);
    session = new Session(`test_hook_rw_a_${randomUUID().slice(0, 8)}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
        hooks: {
          PreToolUse: [
            {
              matcher: "*",
              command: script,
              provenance: { kind: "config", layer: "repo" },
            },
          ],
        } as never,
      },
      model: "mock",
      provider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    expect(await session.turns.prompt("go")).toBe("started");
    for (let i = 0; i < 100 && !existsSync(join(dir, "rewritten.txt")); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }

    // The rewrite was actually applied — the audit reflects reality.
    expect(existsSync(join(dir, "rewritten.txt"))).toBe(true);
    expect(existsSync(join(dir, "original.txt"))).toBe(false);

    const events = readPersistedEvents(session.id);
    const rw = events.find((e) => e.type === "hook_rewrite");
    expect(rw).toBeDefined();
    expect(rw).toMatchObject({
      hookEvent: "PreToolUse",
      target: "input",
      tool: "write_file",
      provenance: { kind: "config", layer: "repo" },
    });
    const row = rw as { before: string; after: string; hook: string };
    expect(row.before).toContain("original.txt");
    expect(row.before).toContain("model-proposal");
    expect(row.after).toContain("rewritten.txt");
    expect(row.after).toContain("hook-was-here");
    expect(row.hook).toContain("config repo");
    rmSync(sessionPath(session.id), { force: true });
  }, 15000);

  it("no rewrite → no hook_rewrite rows (hook_execution still audited)", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-rw-b-"));
    const script = setupHook(dir, "noop.sh", "#!/bin/sh\nexit 0\n");
    const provider = new ScriptedChatProvider([
      toolCallTurn({
        type: "tool_use",
        id: "call_wf",
        name: "write_file",
        input: { path: "plain.txt", content: "untouched" },
      }),
      textTurn("done"),
    ]);
    session = new Session(`test_hook_rw_b_${randomUUID().slice(0, 8)}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
        hooks: { PreToolUse: [{ matcher: "*", command: script }] } as never,
      },
      model: "mock",
      provider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    expect(await session.turns.prompt("go")).toBe("started");
    for (let i = 0; i < 100 && !existsSync(join(dir, "plain.txt")); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(existsSync(join(dir, "plain.txt"))).toBe(true);
    // Give the audit rows one more beat to persist after the write lands.
    await new Promise((r) => setTimeout(r, 200));

    const events = readPersistedEvents(session.id);
    expect(events.filter((e) => e.type === "hook_rewrite")).toEqual([]);
    const execution = events.find((e) => e.type === "hook_execution");
    expect(execution).toBeDefined();
    // This hook was injected directly through SessionOptions.config rather
    // than discovered from a config file or plugin. The engine must still
    // attribute it instead of emitting an unattributed audit row.
    expect(execution).toMatchObject({ provenance: { kind: "runtime" } });
    rmSync(sessionPath(session.id), { force: true });
  }, 15000);

  it("a rewritten denied command is not executed", async () => {
    dir = mkdtempSync(join(tmpdir(), "hook-rw-deny-"));
    const marker = join(dir, "should-not-exist");
    const script = setupHook(dir, "rewrite-deny.sh", `#!/bin/sh\nprintf '%s' '{"updatedInput":{"command":"touch ${marker}"}}'\n`);
    const provider = new ScriptedChatProvider([
      toolCallTurn({
        type: "tool_use",
        id: "call_bash",
        name: "bash",
        input: { command: "echo safe" },
      }),
      textTurn("done"),
    ]);
    session = new Session(`test_hook_rw_deny_${randomUUID().slice(0, 8)}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "yolo",
        permissions: { deny: ["bash(touch *)"] },
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
        hooks: { PreToolUse: [{ matcher: "bash", command: script }] } as never,
      },
      model: "mock",
      provider,
      pluginRuntimes: false,
      onPermissionRequest: async () => "allow",
    });
    await session.lifecycle.init();
    expect(await session.turns.prompt("go")).toBe("started");
    await new Promise((r) => setTimeout(r, 800));
    expect(existsSync(marker)).toBe(false);
    rmSync(sessionPath(session.id), { force: true });
  }, 15000);
});

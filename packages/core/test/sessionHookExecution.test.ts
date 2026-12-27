import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { bindScriptContent, hashCommand } from "@codepilot/hooks/hooks.js";
import { Session } from "@codepilot/session/session.js";
import { sessionPath } from "@codepilot/session/sessionUtils.js";
import { projectStatePath, projectStateRoot } from "@codepilot/platform/projectState.js";
import { readPersistedEvents, textTurn, ScriptedChatProvider } from "./helpers/sessionTestkit.js";
import { writeHookScript } from "./helpers/hookScript.js";

describe("session hook execution audit", () => {
  let dir = "";
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (session) rmSync(sessionPath(session.id), { force: true });
    if (dir) {
      rmSync(projectStateRoot(dir), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists hook execution outcomes without copying the raw hook command", async () => {
    dir = mkdtempSync(join(tmpdir(), "session-hook-exec-"));
    const script = writeHookScript(dir, "prompt-hook.sh", "#!/bin/sh\nexit 0\n").command;
    const trustFile = projectStatePath(dir, "hook_trust.json");
    mkdirSync(dirname(trustFile), { recursive: true });
    writeFileSync(
      trustFile,
      JSON.stringify({
        approved: [hashCommand(bindScriptContent(script, dir))],
      }),
      "utf8",
    );

    session = new Session(`test_hook_exec_${randomUUID().slice(0, 8)}`, {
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
          UserPromptSubmit: [
            {
              matcher: "*",
              command: script,
              provenance: {
                kind: "config",
                layer: "repo",
                path: join(dir, "config.json"),
              },
            },
          ],
        },
      },
      model: "mock",
      provider: new ScriptedChatProvider([textTurn("ok")]),
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    await session.meta.setTitle("test");
    expect(await session.turns.prompt("run")).toBe("started");

    const events = readPersistedEvents(session.id);
    const audit = events.find((e) => e.type === "hook_execution");
    expect(audit).toMatchObject({
      hookEvent: "UserPromptSubmit",
      handlerType: "command",
      outcome: "ok",
      exitCode: 0,
      provenance: { kind: "config", layer: "repo" },
    });
    expect(audit?.type === "hook_execution" ? audit.subjectHash : undefined).toBe(hashCommand(bindScriptContent(script, dir)));
    expect(JSON.stringify(audit)).not.toContain(script);
  });
});

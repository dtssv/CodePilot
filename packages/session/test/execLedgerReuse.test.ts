// Gateways reuse tool-call ids such as call_0 across assistant responses.
// Each sealed call must execute; a later response must not receive the
// earlier write's result.

import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Session } from "@codepilot/session/session.js";
import { readPersistedEvents, ScriptedChatProvider, textTurn, toolCallTurn } from "./helpers/sessionTestkit.js";
import { removeTempTree } from "./tempTree.js";

describe("exec ledger across reused call ids", () => {
  let dir = "";
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    session = undefined;
    if (dir) {
      removeTempTree(dir);
      dir = "";
    }
  });

  it("writes both files when two responses reuse call_0", async () => {
    dir = mkdtempSync(join(tmpdir(), "exec-ledger-"));
    const provider = new ScriptedChatProvider([
      toolCallTurn({
        type: "tool_use",
        id: "call_0",
        name: "write_file",
        input: { path: "a.txt", content: "first\n" },
      }),
      toolCallTurn({
        type: "tool_use",
        id: "call_0",
        name: "write_file",
        input: { path: "b.txt", content: "second\n" },
      }),
      textTurn("done"),
    ]);
    session = new Session(`test_exec_ledger_${randomUUID().slice(0, 8)}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
      },
      model: "mock",
      provider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    expect(await session.turns.prompt("write both")).toBe("started");
    await session.lifecycle.waitUntilIdle();
    expect(existsSync(join(dir, "a.txt"))).toBe(true);
    expect(existsSync(join(dir, "b.txt"))).toBe(true);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("first\n");
    expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("second\n");

    const results = readPersistedEvents(session.id).filter((e) => e.type === "tool_result");
    expect(results).toHaveLength(2);
    expect(results.every((e) => e.type === "tool_result" && !String(e.content).includes("already ran"))).toBe(true);
  }, 60_000);
});

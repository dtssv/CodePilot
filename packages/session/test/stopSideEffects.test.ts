// Stop must not start any later side effect in the same batch. The first
// mutating call may already be running; every call that had not started
// stays unstarted.

import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Session } from "@codepilot/session/session.js";
import "@codepilot/session/sessionFactory.js";
import { readPersistedEvents, ScriptedChatProvider, textTurn } from "./helpers/sessionTestkit.js";

describe("stop side effects", () => {
  let dir = "";
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    session = undefined;
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = "";
    }
  });

  it("does not start a later write after Stop", async () => {
    dir = mkdtempSync(join(tmpdir(), "stop-fx-"));
    const provider = new ScriptedChatProvider([
      [
        {
          kind: "tool_call",
          messageId: "m_stop",
          toolCall: {
            type: "tool_use",
            id: "w1",
            name: "bash",
            input: { command: "sleep 2; echo first > a.txt" },
          },
        },
        {
          kind: "tool_call",
          messageId: "m_stop",
          toolCall: {
            type: "tool_use",
            id: "w2",
            name: "write_file",
            input: { path: "b.txt", content: "second\n" },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      textTurn("done"),
    ]);
    session = new Session(`test_stop_fx_${randomUUID().slice(0, 8)}`, {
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
    await vi.waitFor(
      () => {
        const started = readPersistedEvents(session!.id).some((e) => e.type === "tool_started" && (e as { toolCallId?: string }).toolCallId === "w1");
        expect(started).toBe(true);
      },
      { timeout: 8_000 },
    );
    const stoppedAt = Date.now();
    session.lifecycle.cancel();
    await session.lifecycle.waitUntilIdle();
    expect(Date.now() - stoppedAt).toBeLessThan(8_000);
    expect(existsSync(join(dir, "b.txt"))).toBe(false);
    const events = readPersistedEvents(session.id);
    expect(events.some((e) => e.type === "tool_started" && (e as { toolCallId?: string }).toolCallId === "w2")).toBe(false);
    const w2 = events.find((e) => e.type === "tool_result" && (e as { toolCallId?: string }).toolCallId === "w2") as
      | { content?: string; error?: { code?: string } }
      | undefined;
    expect(w2).toBeDefined();
    expect(w2?.error?.code === "cancelled" || /interrupt|stopp|cancel|had no effect/i.test(String(w2?.content ?? ""))).toBe(true);
  }, 15_000);

  it("leaves no sleep process after Stop", async () => {
    dir = mkdtempSync(join(tmpdir(), "stop-proc-"));
    const provider = new ScriptedChatProvider([
      [
        {
          kind: "tool_call",
          messageId: "m_sleep",
          toolCall: {
            type: "tool_use",
            id: "s1",
            name: "bash",
            input: { command: "sleep 20" },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      textTurn("done"),
    ]);
    session = new Session(`test_stop_proc_${randomUUID().slice(0, 8)}`, {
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
    expect(await session.turns.prompt("sleep")).toBe("started");
    await vi.waitFor(
      () => {
        const started = readPersistedEvents(session!.id).some((e) => e.type === "tool_started" && (e as { toolCallId?: string }).toolCallId === "s1");
        expect(started).toBe(true);
      },
      { timeout: 8_000 },
    );
    const { execFileSync } = await import("node:child_process");
    const sleepLines = (): string[] =>
      execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" })
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /\bsleep 20\b/.test(line));
    const before = new Set(sleepLines());
    const stoppedAt = Date.now();
    session.lifecycle.cancel();
    await session.lifecycle.waitUntilIdle();
    expect(Date.now() - stoppedAt).toBeLessThan(8_000);
    expect(sleepLines().filter((line) => !before.has(line))).toEqual([]);
  }, 20_000);
});

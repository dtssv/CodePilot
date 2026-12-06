import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { assertConsistency, ConsistencyError } from "../src/agent/consistency.js";
import { compactTranscriptToProviderMessages } from "../src/agent/agent-messages.js";
import { Session } from "../src/session/session.js";
import { sessionPath } from "../src/session/session-utils.js";
import type { Event } from "../src/types.js";
import {
  readPersistedEvents,
  ScriptedChatProvider,
  textTurn,
  type ScriptedChatProvider as ScriptedProvider,
} from "./helpers/sessionTestkit.js";
import type { StreamEvent } from "../src/providers/types.js";

function attemptRows(events: readonly Event[]): Array<Extract<Event, { type: "attempt" }>> {
  return events.filter((e): e is Extract<Event, { type: "attempt" }> => e.type === "attempt");
}

describe("attempt event persistence", () => {
  let dir = "";
  let session: Session | undefined;

  afterEach(async () => {
    await session?.dispose().catch(() => undefined);
    session = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  async function runSession(
    name: string,
    script: StreamEvent[][],
  ): Promise<{ provider: ScriptedProvider; events: Event[] }> {
    dir = mkdtempSync(join(tmpdir(), `attempt-${name}-`));
    const id = `attempt_${name}_${Math.random().toString(16).slice(2)}`;
    const provider = new ScriptedChatProvider(script);
    session = new Session(id, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
        stopVerify: "off",
      } as never,
      model: "mock",
      provider,
      pluginRuntimes: false,
    });
    await session.init();
    expect(await session.prompt("go")).toBe("started");
    for (let i = 0; i < 240; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (!existsSync(sessionPath(id))) continue;
      const rows = readPersistedEvents(id);
      const statuses = rows.filter((e): e is Extract<Event, { type: "status" }> => e.type === "status");
      if (statuses.at(-1)?.status === "idle") break;
    }
    await session.waitForIdle?.().catch(() => undefined);
    const events = readPersistedEvents(id);
    rmSync(sessionPath(id), { force: true });
    return { provider, events };
  }

  it("records a retry attempt without changing the model-visible send view or rebuilt history", async () => {
    const { provider, events } = await runSession("retry", [
      [{ kind: "error", message: "socket hang up (ECONNRESET)" }],
      textTurn("recovered"),
    ]);

    const attempts = attemptRows(events);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      type: "attempt",
      turn: 0,
      attemptIndex: 0,
      outcome: "retry",
      failureKind: "transient",
    });
    expect(JSON.stringify(attempts[0])).not.toContain("socket hang up");
    expect(JSON.stringify(attempts[0])).not.toContain("ECONNRESET");

    expect(JSON.stringify(provider.calls[0]?.messages)).toBe(
      JSON.stringify(provider.calls[1]?.messages),
    );
    const withAttempts = compactTranscriptToProviderMessages(events, "");
    const withoutAttempts = compactTranscriptToProviderMessages(
      events.filter((e) => e.type !== "attempt"),
      "",
    );
    expect(JSON.stringify(withAttempts)).toBe(JSON.stringify(withoutAttempts));
  }, 15_000);

  it("records a sealed attempt with started-tool count, failure kind, shrink step, and usage", async () => {
    const { events } = await runSession("sealed", [
      [
        {
          kind: "tool_call",
          messageId: "m_write",
          toolCall: {
            type: "tool_use",
            id: "write_1",
            name: "write_file",
            input: { path: "sealed.txt", content: "kept" },
          },
        },
        { kind: "usage", usage: { input: 17, output: 3 } },
        { kind: "error", message: "413 Payload Too Large" },
      ],
      textTurn("recovered"),
    ]);

    const attempts = attemptRows(events);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      type: "attempt",
      turn: 0,
      attemptIndex: 0,
      outcome: "sealed",
      failureKind: "payload_too_large",
      sealedToolCalls: 1,
      shrinkStep: "payload",
      usage: { input: 17, output: 3 },
    });
    const result = events.find(
      (e): e is Extract<Event, { type: "tool_result" }> =>
        e.type === "tool_result" && e.toolCallId === "write_1",
    );
    expect(result?.isError).toBeFalsy();
    expect(result?.content).toContain("wrote");
  }, 15_000);

  it("I7: consistency treats attempt rows as deliberately outside provider messages", () => {
    const events: Event[] = [
      { type: "message", id: "u1", role: "user", content: [{ type: "text", text: "go" }] },
      {
        type: "attempt",
        turn: 0,
        attemptIndex: 0,
        outcome: "retry",
        failureKind: "transient",
        ts: 1,
      },
      { type: "message", id: "a1", role: "assistant", content: [{ type: "text", text: "ok" }] },
    ];
    const providerMessages = compactTranscriptToProviderMessages(events, "");
    expect(JSON.stringify(providerMessages)).toBe(
      JSON.stringify(compactTranscriptToProviderMessages(events.filter((e) => e.type !== "attempt"), "")),
    );
    expect(() => assertConsistency(providerMessages, events)).not.toThrow();

    const corrupted = providerMessages.slice();
    corrupted.splice(1, 0, {
      role: "user",
      content: [{ type: "text", text: "attempt retry diagnostic leaked into model history" }],
    });
    expect(() => assertConsistency(corrupted, events)).toThrow(ConsistencyError);
  });
});

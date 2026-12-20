// Server-computed recovery guidance: error events carry the next step as a
// structured field so every client — including ones that cannot share the
// TypeScript rendering kit — shows the same verbatim guidance. Legacy events
// without the field still classify at render time; this file pins the
// server-side attachment for newly emitted events.

import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { Session } from "../src/session/session.js";
import { sessionPath } from "../src/session/session-utils.js";
import type { Event } from "../src/types.js";
import {
  readPersistedEvents,
  ScriptedChatProvider,
} from "./helpers/sessionTestkit.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";

describe("server-computed error recovery hints", () => {
  let dir = "";
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    session = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  async function runFailingSession(
    name: string,
    script: StreamEvent[][],
  ): Promise<Event[]> {
    dir = mkdtempSync(join(tmpdir(), `rechint-${name}-`));
    const id = `rechint_${name}_${Math.random().toString(16).slice(2)}`;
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
    await session.lifecycle.init();
    expect(await session.turns.prompt("go")).toBe("started");
    for (let i = 0; i < 240; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (!existsSync(sessionPath(id))) continue;
      const rows = readPersistedEvents(id);
      const statuses = rows.filter((e): e is Extract<Event, { type: "status" }> => e.type === "status");
      if (statuses.at(-1)?.status === "idle") break;
    }
    await session.waitForIdle?.().catch(() => undefined);
    return readPersistedEvents(id);
  }

  it("an auth-failure error event carries the auth next step verbatim", async () => {
    const script: StreamEvent[][] = Array.from({ length: 8 }, () => [
      { kind: "error", message: "openai error 401: invalid api key" } as StreamEvent,
    ]);
    const events = await runFailingSession("auth", script);
    const errors = events.filter((e): e is Extract<Event, { type: "error" }> => e.type === "error");
    const err = errors.find((e) => e.message.includes("401"));
    expect(err, "an error event should surface").toBeTruthy();
    expect(typeof (err as { recoveryHint?: unknown }).recoveryHint).toBe("string");
    expect((err as unknown as { recoveryHint: string }).recoveryHint).toContain("/connect");
  }, 30_000);

  it("an overloaded provider carries the transient next step, distinct from auth", async () => {
    const script: StreamEvent[][] = Array.from({ length: 8 }, () => [
      { kind: "error", message: "openai error 529: overloaded" } as StreamEvent,
    ]);
    const events = await runFailingSession("overload", script);
    const errors = events.filter((e): e is Extract<Event, { type: "error" }> => e.type === "error");
    const err = errors.find((e) => e.message.includes("529"));
    expect(err, "an error event should surface").toBeTruthy();
    expect(typeof (err as { recoveryHint?: unknown }).recoveryHint).toBe("string");
    expect((err as unknown as { recoveryHint: string }).recoveryHint).toContain("retry in a moment");
  }, 30_000);
});

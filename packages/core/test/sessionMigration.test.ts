import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_FORMAT_VERSION, UnsupportedSessionVersionError, migrateSessionEvents, migrateV0ToV1 } from "@codepilot/session-store/migrate.js";
import { createSession, deleteSession, getSessionsDir } from "@codepilot/session/session.js";
import type { Event } from "../src/types.js";

describe("session format migration", () => {
  it("migrates legacy v0 events to v1 (schemaVersion + legacy plan status)", () => {
    const legacy = [
      {
        type: "plan",
        steps: [
          { id: "1", title: "a", status: "blocked" },
          { id: "2", title: "b", status: "completed" },
        ],
      },
      {
        type: "message",
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "hi" }],
      },
    ] as unknown as Event[];

    const res = migrateSessionEvents(legacy, 0, SESSION_FORMAT_VERSION);
    expect(res.migrated).toBe(true);
    expect(res.fromVersion).toBe(0);
    expect(res.toVersion).toBe(1);
    const plan = res.events[0] as Extract<Event, { type: "plan" }>;
    expect(plan.steps[0]?.status).toBe("pending");
    expect(plan.steps[1]?.status).toBe("completed");
    expect(plan.schemaVersion).toBe(1);
    expect(res.events[1]?.schemaVersion).toBe(1);
  });

  it("is a no-op when version already matches", () => {
    const events: Event[] = [
      {
        type: "message",
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "ok" }],
        schemaVersion: 1,
      },
    ];
    const res = migrateSessionEvents(events, 1, 1);
    expect(res.migrated).toBe(false);
    expect(res.events).toBe(events);
  });

  it("throws UnsupportedSessionVersionError for future format versions", () => {
    expect(() => migrateSessionEvents([], SESSION_FORMAT_VERSION + 1, SESSION_FORMAT_VERSION)).toThrow(UnsupportedSessionVersionError);
  });

  it("throws when a migration step in the chain is missing", () => {
    expect(() => migrateSessionEvents([], 0, 2, [{ from: 0, to: 1, migrate: migrateV0ToV1 }])).toThrow(/Missing session format migration/i);
  });

  it("rejects opening a JSONL file whose format header exceeds supported version", async () => {
    const id = `future-version-test-${Date.now()}`;
    const dir = mkdtempSync(join(tmpdir(), "cp-future-ver-"));
    mkdirSync(getSessionsDir(), { recursive: true });
    writeFileSync(join(getSessionsDir(), `${id}.jsonl`), `${JSON.stringify({ type: "format", version: 99 })}\n`);
    try {
      await expect(
        createSession({
          cwd: dir,
          sessionId: id,
          config: { sandbox: { mode: "off" } },
        }),
      ).rejects.toThrow(UnsupportedSessionVersionError);
    } finally {
      await deleteSession(id).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

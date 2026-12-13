// persist rollback: when the JSONL append fails after the event was pushed
// to the in-memory `persisted` list, the push (and the link-chain head) must
// be rolled back so memory and disk don't silently fork.

import { mkdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Event } from "../src/types.js";
import { sessionPersistEvent } from "@codepilot/session-store/append.js";
import type { PersistHost } from "../src/session/session-rehydrate.js";
import { sessionPath } from "../src/session/session-utils.js";

function fakeHost(id: string): PersistHost {
  return {
    id,
    cwd: "/tmp",
    readOnly: false,
    gitBranchCache: "main",
    persisted: [],
    lastPersistedLinkId: "prev-link",
    eventSink: undefined,
  } as unknown as PersistHost;
}

describe("sessionPersistEvent rollback", () => {
  it("un-pushes the event and restores the link head when appendFile fails", async () => {
    const id = `test-rollback-${randomUUID()}`;
    // A directory at the session file path makes appendFile fail (EISDIR).
    mkdirSync(sessionPath(id), { recursive: true });
    try {
      const host = fakeHost(id);
      const ev = {
        type: "message",
        id: "m1",
        role: "user",
        content: "hello",
      } as unknown as Event;
      await expect(sessionPersistEvent(host, ev)).rejects.toThrow();
      expect(host.persisted).toHaveLength(0);
      expect(host.lastPersistedLinkId).toBe("prev-link");
    } finally {
      rmSync(sessionPath(id), { recursive: true, force: true });
    }
  });

  it("keeps the event persisted when the append succeeds", async () => {
    const id = `test-persist-ok-${randomUUID()}`;
    const host = fakeHost(id);
    const ev = {
      type: "message",
      id: "m1",
      role: "user",
      content: "hello",
    } as unknown as Event;
    await sessionPersistEvent(host, ev);
    expect(host.persisted).toHaveLength(1);
    expect(host.lastPersistedLinkId).toBe("m1");
    rmSync(sessionPath(id), { force: true });
  });
});

// persist rollback: when the JSONL append fails after the event was pushed
// to the in-memory `persisted` list, the push (and the link-chain head) must
// be rolled back so memory and disk don't silently fork.

import { mkdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { Event } from "../src/types.js";
import { sessionPersistEvent } from "@codepilot/session-store/append.js";
import type { PersistHost } from "@codepilot/session/sessionRehydrate.js";
import { sessionPath } from "@codepilot/session/sessionUtils.js";

function fakeHost(id: string): PersistHost {
  const host: Record<string, unknown> = {
    id,
    cwd: "/tmp",
    readOnly: false,
    gitBranchCache: "main",
    persisted: [] as Event[],
    lastPersistedLinkId: "prev-link",
    eventSink: undefined,
  };
  host.setGitBranchCache = (value: unknown) => {
    host.gitBranchCache = value;
  };
  host.setNodeSeq = (value: unknown) => {
    host.nodeSeq = value;
  };
  host.setLastPersistedLinkId = (value: unknown) => {
    host.lastPersistedLinkId = value;
  };
  host.setTreeLeafNodeId = (value: unknown) => {
    host.treeLeafNodeId = value;
  };
  host.appendPersisted = (event: Event) => {
    (host.persisted as Event[]).push(event);
  };
  host.removePersistedEvent = (event: Event) => {
    const persisted = host.persisted as Event[];
    const idx = persisted.lastIndexOf(event);
    if (idx >= 0) persisted.splice(idx, 1);
  };
  host.appendAllPersisted = () => {};
  host.appendEvent = () => {};
  host.notify = () => {};
  return host as unknown as PersistHost;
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

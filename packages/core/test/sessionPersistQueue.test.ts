// persist serialization: fire-and-forget persistEvent calls must land on disk
// in push order (the link chain encodes line order), and a failed write must
// roll back ITS event by identity — not whatever happens to be last.

import { readFileSync, rmSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Event } from "../src/types.js";
import { sessionPath } from "@codepilot/session/sessionUtils.js";

let failNextOpen = false;

vi.mock("node:fs/promises", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...orig,
    open: vi.fn(async (path: Parameters<typeof orig.open>[0], flags?: string, mode?: number) => {
      if (failNextOpen) {
        failNextOpen = false;
        throw new Error("injected write failure");
      }
      return orig.open(path, flags, mode);
    }),
  };
});

const { sessionPersistEvent } = await import("@codepilot/session-store/append.js");
type PersistHost = import("@codepilot/session/sessionRehydrate.js").PersistHost;

function fakeHost(id: string): PersistHost {
  const host: Record<string, unknown> = {
    id,
    cwd: "/tmp",
    readOnly: false,
    gitBranchCache: "main",
    persisted: [] as Event[],
    lastPersistedLinkId: undefined,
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

function msg(id: string): Event {
  return {
    type: "message",
    id,
    role: "user",
    content: "hello",
  } as unknown as Event;
}

const created: string[] = [];

function newId(tag: string): string {
  const id = `test-queue-${tag}-${randomUUID()}`;
  created.push(id);
  return id;
}

afterEach(() => {
  for (const id of created.splice(0)) {
    rmSync(sessionPath(id), { force: true });
  }
});

describe("sessionPersistEvent write queue", () => {
  it("serializes concurrent persists in push order and chmods 0600", async () => {
    const id = newId("order");
    const host = fakeHost(id);
    // Fire without awaiting — the queue must still land m1,m2,m3 in order.
    const p1 = sessionPersistEvent(host, msg("m1"));
    const p2 = sessionPersistEvent(host, msg("m2"));
    const p3 = sessionPersistEvent(host, msg("m3"));
    await Promise.all([p1, p2, p3]);

    const lines = readFileSync(sessionPath(id), "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; id?: string });
    const ids = lines.filter((l) => l.type === "message").map((l) => l.id);
    expect(ids).toEqual(["m1", "m2", "m3"]);
    // parentId chain follows line order: m2 → m1, m3 → m2.
    const msgs = lines.filter((l) => l.type === "message") as Array<{
      id: string;
      parentId?: string;
    }>;
    expect(msgs[1]!.parentId).toBe("m1");
    expect(msgs[2]!.parentId).toBe("m2");
    if (process.platform !== "win32") expect(statSync(sessionPath(id)).mode & 0o777).toBe(0o600);
  });

  it("rolls back a failed write by identity, keeping later successful events", async () => {
    const id = newId("splice");
    const host = fakeHost(id);
    failNextOpen = true;
    const failing = sessionPersistEvent(host, msg("bad"));
    const later = sessionPersistEvent(host, msg("good"));

    await expect(failing).rejects.toThrow("injected write failure");
    await later;

    // The failed event is spliced out; the later successful one stays, and the
    // link head is NOT rewound past it; popping the head would drop "good".
    const persisted = host.persisted.map((e) => (e as { id?: string }).id);
    expect(persisted).toEqual(["good"]);
    expect(host.lastPersistedLinkId).toBe("good");
    const onDisk = readFileSync(sessionPath(id), "utf-8");
    expect(onDisk).toContain("good");
    // No LINE for the failed event; "good" keeping parentId:"bad" is correct —
    // the chain head is not rewound once a newer event claimed it.
    const diskIds = onDisk
      .trim()
      .split("\n")
      .map((l) => (JSON.parse(l) as { id?: string }).id);
    expect(diskIds).not.toContain("bad");
  });
});

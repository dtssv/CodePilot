import { readFileSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts/events.js";
import { SessionPersistHaltedError, _setAppendFaultForTests, sessionPersistEvent } from "../src/append.js";
import type { StoreWriteHost } from "../src/hostTypes.js";
import { sessionPath } from "../src/paths.js";

function fixedId(prefix: string): string {
  return `${prefix}-${"a".repeat(8)}`;
}

function host(id: string): StoreWriteHost {
  const h: StoreWriteHost = {
    id,
    cwd: "/tmp",
    coreVersion: "test",
    readOnly: false,
    gitBranchCache: "main",
    persisted: [],
    lastPersistedLinkId: undefined,
    artifacts: {
      write: async () => "ref",
      read: async () => "",
      size: async () => null,
    },
    eventSink: undefined,
    events: [],
    notify() {},
    setGitBranchCache(value) {
      h.gitBranchCache = value;
    },
    setNodeSeq(value) {
      h.nodeSeq = value;
    },
    setLastPersistedLinkId(value) {
      h.lastPersistedLinkId = value;
    },
    setTreeLeafNodeId(value) {
      h.treeLeafNodeId = value;
    },
    appendPersisted(event) {
      (h.persisted as Event[]).push(event);
    },
    removePersistedEvent(event) {
      const persisted = h.persisted as Event[];
      const idx = persisted.lastIndexOf(event);
      if (idx >= 0) persisted.splice(idx, 1);
    },
    appendAllPersisted(event) {
      (h.allPersisted as Event[] | undefined)?.push(event);
    },
    appendEvent(event) {
      (h.events as Event[]).push(event);
    },
  };
  return h;
}

function msg(id: string, content: string): Event {
  return { type: "message", id, role: "user", content } as unknown as Event;
}

function diskLines(id: string): string[] {
  const text = readFileSync(sessionPath(id), "utf-8");
  return text.split("\n").filter((line) => line.length > 0);
}

afterEach(() => {
  _setAppendFaultForTests({});
});

describe("append atomicity", () => {
  it("rolls back every partial write so reopen sees no torn line and keeps acknowledged events", {
    timeout: 60_000,
  }, async () => {
    const second = msg("next", "partial-write-target");
    // Session ids in this loop share one length, so the stamped line length
    // is stable and a probe write measures the payload every fault hits.
    const probeId = fixedId("append-probe");
    const probe = host(probeId);
    await sessionPersistEvent(probe, msg("kept", "acknowledged"));
    const probeBefore = readFileSync(sessionPath(probeId));
    await sessionPersistEvent(probe, second);
    const payload = readFileSync(sessionPath(probeId)).subarray(probeBefore.length);
    rmSync(sessionPath(probeId), { force: true });

    try {
      for (let n = 0; n <= payload.length; n++) {
        const freshId = fixedId("append-atom");
        const fresh = host(freshId);
        try {
          await sessionPersistEvent(fresh, msg("kept", "acknowledged"));
          const before = readFileSync(sessionPath(freshId));
          _setAppendFaultForTests({ failAfterBytes: n });
          await expect(sessionPersistEvent(fresh, second)).rejects.toThrow(/injected append failure/);
          const after = readFileSync(sessionPath(freshId));
          expect(after.equals(before)).toBe(true);
          const lines = diskLines(freshId);
          for (const line of lines) JSON.parse(line);
          expect(lines.some((line) => line.includes('"next"'))).toBe(false);
          expect(lines.some((line) => line.includes('"kept"'))).toBe(true);
          expect(fresh.persisted.map((e) => (e as { id?: string }).id)).toEqual(["kept"]);
        } finally {
          rmSync(sessionPath(freshId), { force: true });
        }
      }
    } finally {
      rmSync(sessionPath(probeId), { force: true });
    }
  });

  it("halts the session and reports when rollback itself fails", async () => {
    const id = fixedId("append-halt");
    const notices: Event[] = [];
    const h = host(id);
    h.notify = (e) => {
      notices.push(e);
    };
    try {
      await sessionPersistEvent(h, msg("kept", "acknowledged"));
      _setAppendFaultForTests({ failAfterBytes: 4, failTruncate: true });
      await expect(sessionPersistEvent(h, msg("lost", "x"))).rejects.toBeInstanceOf(SessionPersistHaltedError);
      expect(h._persistHalted).toBe(true);
      expect(notices.some((e) => e.type === "system_notice" && e.kind === "session_persist_halted")).toBe(true);
      await expect(sessionPersistEvent(h, msg("later", "y"))).rejects.toBeInstanceOf(SessionPersistHaltedError);
      expect(h.persisted.map((e) => (e as { id?: string }).id)).toEqual(["kept"]);
    } finally {
      rmSync(sessionPath(id), { force: true });
    }
  });
});

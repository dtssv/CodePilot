import { describe, expect, it, beforeEach } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getSessionsDir } from "@codepilot/session-store/paths.js";
import { readMergedSessionEvents } from "@codepilot/session-store/read.js";
import { readSessionEventsWithFork } from "@codepilot/session-store/readEvents.js";
import { loadSessionEventsSync } from "@codepilot/session-store/forkChain.js";
import { formatSessionHeaderLine } from "@codepilot/session-store/format.js";

type ForkSpec = {
  sessionId: string;
  atEventIndex?: number;
  fullHistory?: boolean;
};

function msg(id: string, text: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "message",
    id,
    role: "user",
    content: [{ type: "text", text }],
    ...extra,
  });
}

function writeSession(id: string, lines: string[], fork?: ForkSpec): void {
  const header = formatSessionHeaderLine(fork);
  writeFileSync(join(getSessionsDir(), `${id}.jsonl`), `${[header, ...lines].join("\n")}\n`, "utf-8");
}

function writeLeaf(id: string, leaf: string): void {
  writeFileSync(join(getSessionsDir(), `${id}.leaf`), leaf, "utf-8");
}

const IDS = ["urp-root", "urp-mid", "urp-leaf", "urp-solo", "urp-bare", "urp-br"];

beforeEach(() => {
  mkdirSync(getSessionsDir(), { recursive: true });
  for (const id of IDS) {
    for (const ext of [".jsonl", ".jsonl.br", ".leaf"]) {
      rmSync(join(getSessionsDir(), `${id}${ext}`), { force: true });
    }
  }
});

describe("unified read pipeline", () => {
  it("honours atEventIndex cutoffs in the inherited prefix", async () => {
    writeSession("urp-root", [msg("r1", "one"), msg("r2", "two"), msg("r3", "three")]);
    writeSession("urp-leaf", [msg("c1", "child")], {
      sessionId: "urp-root",
      atEventIndex: 2,
    });
    const events = await readSessionEventsWithFork("urp-leaf");
    expect(events.map((e) => e.id)).toEqual(["r1", "r2", "c1"]);
  });

  it("applies cutoffs per link in a multi-level chain", async () => {
    writeSession("urp-root", [msg("r1", "one"), msg("r2", "two"), msg("r3", "three")]);
    writeSession("urp-mid", [msg("m1", "mid")], {
      sessionId: "urp-root",
      atEventIndex: 2,
    });
    writeSession("urp-leaf", [msg("c1", "child")], {
      sessionId: "urp-mid",
      atEventIndex: 3,
    });
    // mid contributes r1,r2,m1 (3 events); leaf cuts its inherited prefix at 3 → all of it.
    const events = await readSessionEventsWithFork("urp-leaf");
    expect(events.map((e) => e.id)).toEqual(["r1", "r2", "m1", "c1"]);
  });

  it("passes the full prefix when the fork asks for fullHistory", async () => {
    writeSession("urp-root", [msg("r1", "one"), msg("r2", "two")]);
    writeSession("urp-leaf", [msg("c1", "child")], {
      sessionId: "urp-root",
      fullHistory: true,
    });
    const events = await readSessionEventsWithFork("urp-leaf");
    expect(events.map((e) => e.id)).toEqual(["r1", "r2", "c1"]);
  });

  it("reads headerless legacy sessions through the migration path", async () => {
    writeFileSync(join(getSessionsDir(), "urp-bare.jsonl"), `${msg("b1", "legacy")}\n`, "utf-8");
    const events = await readSessionEventsWithFork("urp-bare");
    expect(events.map((e) => e.id)).toEqual(["b1"]);
  });

  it("branch-selects to the leaf sidecar for metadata reads", async () => {
    // Two branches: root message shared, then branch A (a2) and branch B (b2).
    writeSession("urp-br", [
      msg("n1", "root", { nodeId: "n1", treeParent: null }),
      msg("a2", "branch-a", { nodeId: "a2", treeParent: "n1" }),
      msg("b2", "branch-b", { nodeId: "b2", treeParent: "n1" }),
    ]);
    writeLeaf("urp-br", "a2");
    const events = await readSessionEventsWithFork("urp-br");
    expect(events.map((e) => e.id)).toEqual(["n1", "a2"]);
  });

  it("returns own events when the parent file is missing", async () => {
    writeSession("urp-leaf", [msg("c1", "child")], {
      sessionId: "urp-nonexistent",
      atEventIndex: 1,
    });
    const events = await readSessionEventsWithFork("urp-leaf");
    expect(events.map((e) => e.id)).toEqual(["c1"]);
  });

  it("sync and async readers produce identical events for the same fixture", async () => {
    writeSession("urp-root", [msg("r1", "one"), msg("r2", "two"), msg("r3", "three")]);
    writeSession("urp-leaf", [msg("c1", "child")], {
      sessionId: "urp-root",
      atEventIndex: 2,
    });
    const asyncEvents = await readSessionEventsWithFork("urp-leaf");
    const syncEvents = loadSessionEventsSync(getSessionsDir(), "urp-leaf");
    expect(syncEvents).toEqual(asyncEvents);
  });

  it("readMergedSessionEvents reports fork metadata and corruption counts", async () => {
    writeSession("urp-root", [msg("r1", "one")]);
    writeFileSync(
      join(getSessionsDir(), "urp-leaf.jsonl"),
      `${[formatSessionHeaderLine({ sessionId: "urp-root" }), msg("c1", "child"), "{ not json", JSON.stringify({ noType: true })].join("\n")}\n`,
      "utf-8",
    );
    const merged = await readMergedSessionEvents("urp-leaf");
    expect(merged).not.toBeNull();
    expect(merged!.forkedFrom?.sessionId).toBe("urp-root");
    expect(merged!.corruptLines).toBe(2);
    expect(merged!.inheritedCount).toBe(1);
  });

  it("returns null for a session that exists neither live nor cold", async () => {
    expect(await readMergedSessionEvents("urp-nonexistent")).toBeNull();
    expect(await readSessionEventsWithFork("urp-nonexistent")).toEqual([]);
  });
});

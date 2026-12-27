// session-store independent contract: the read/write pipelines are exercised
// directly against on-disk JSONL without constructing a Session. Covers the
// four acceptance surfaces — corrupt-tail repair, format migration, fork
// metadata inheritance, and leaf projection — plus the structural proof that
// an in-memory artifact store satisfies the store host contract.

import { readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { readSessionDiskImage } from "@codepilot/session-store/read.js";
import type { StoreReadHost } from "@codepilot/session-store/hostTypes.js";
import { SESSIONS_DIR, sessionPath, leafSidecarPath } from "@codepilot/session-store/paths.js";
import { formatSessionHeaderLine } from "@codepilot/session-store/format.js";
import type { Event } from "../src/types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function memoryArtifacts() {
  const store = new Map<string, string>();
  return {
    write: async (content: string | Uint8Array) => {
      const ref = `ref_${store.size}`;
      store.set(ref, typeof content === "string" ? content : Buffer.from(content).toString("utf-8"));
      return ref;
    },
    read: async (ref: string) => store.get(ref) ?? "",
    size: async (ref: string) => store.get(ref)?.length ?? null,
  };
}

function host(id: string, readOnly = false): StoreReadHost & { tornTailRepairs: number } {
  const h = {
    id,
    readOnly,
    tornTailRepairs: 0,
    artifacts: memoryArtifacts(),
    setTornTailRepairs(value: number) {
      h.tornTailRepairs = value;
    },
  };
  return h;
}

const identity = (events: Event[]): Event[] => events;

function writeJsonl(id: string, lines: string[]): void {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  writeFileSync(sessionPath(id), `${lines.join("\n")}\n`, "utf-8");
}

function msg(text: string): string {
  return JSON.stringify({
    type: "message",
    role: "user",
    content: text,
    schemaVersion: 1,
  });
}

describe("session-store read pipeline (independent of the Session facade)", () => {
  it("repairs a torn tail and reports it on the host", async () => {
    const id = "store_torn1";
    writeJsonl(id, [msg("one"), msg("two")]);
    // tear the tail: strip the trailing newline and append a partial JSON fragment
    const p = sessionPath(id);
    writeFileSync(p, `${readFileSync(p, "utf-8")}{"type":"mess`, "utf-8");
    const h = host(id);
    const image = await readSessionDiskImage(h, identity);
    expect(image).not.toBeNull();
    expect(h.tornTailRepairs).toBe(1);
    expect(image!.events.filter((e) => e.type === "message")).toHaveLength(2);
    // the file itself was truncated to the last complete record
    expect(readFileSync(p, "utf-8").endsWith("\n")).toBe(true);
  });

  it("migrates legacy v0 events while reading", async () => {
    const id = "store_migrate1";
    // v0: no format header, plan-status events without schemaVersion
    writeJsonl(id, [JSON.stringify({ type: "message", role: "user", content: "legacy" })]);
    const h = host(id);
    const image = await readSessionDiskImage(h, identity);
    expect(image).not.toBeNull();
    const events = image!.events.filter((e) => e.type === "message");
    expect(events).toHaveLength(1);
    expect((events[0] as { schemaVersion?: number }).schemaVersion).toBe(1);
    expect(readFileSync(sessionPath(id), "utf-8").startsWith('{"type":"format"')).toBe(true);
    expect(readFileSync(`${sessionPath(id)}.v0`, "utf-8")).toContain("legacy");
  });

  it("resolves fork metadata and inherits the parent prefix", async () => {
    mkdirSync(SESSIONS_DIR, { recursive: true });
    const parent = "store_parent1";
    writeJsonl(parent, [formatSessionHeaderLine(undefined).trim(), msg("parent-one"), msg("parent-two")]);
    const child = "store_child1";
    const header = formatSessionHeaderLine({
      sessionId: parent,
      atEventIndex: undefined,
      fullHistory: false,
    } as never).trim();
    writeJsonl(child, [header, msg("child-one")]);
    const h = host(child);
    const image = await readSessionDiskImage(h, identity);
    expect(image).not.toBeNull();
    expect(image!.forkedFrom?.sessionId).toBe(parent);
    // inherited prefix precedes the child's own events
    const texts = image!.events.filter((e) => e.type === "message").map((e) => (e as { content: string }).content);
    expect(texts).toEqual(["parent-one", "parent-two", "child-one"]);
    expect(image!.inheritedCount).toBe(2);
  });

  it("selects the leaf recorded in the sidecar over the tree default", async () => {
    const id = "store_leaf1";
    // two chained events carrying explicit node ids: n_x_1 then n_x_2
    const e1 = JSON.stringify({
      type: "message",
      role: "user",
      content: "a",
      schemaVersion: 1,
      nodeId: `n_${id}_1`,
    });
    const e2 = JSON.stringify({
      type: "message",
      role: "assistant",
      content: "b",
      schemaVersion: 1,
      nodeId: `n_${id}_2`,
      treeParent: `n_${id}_1`,
    });
    writeJsonl(id, [e1, e2]);
    mkdirSync(SESSIONS_DIR, { recursive: true });
    writeFileSync(leafSidecarPath(id), `n_${id}_1`, "utf-8");
    const h = host(id);
    const image = await readSessionDiskImage(h, identity);
    expect(image).not.toBeNull();
    expect(image!.leafNodeId).toBe(`n_${id}_1`);
  });

  it("returns null for a session with no file", async () => {
    const h = host("store_nonexistent");
    expect(await readSessionDiskImage(h, identity)).toBeNull();
  });

  it("a read-only open never truncates a torn tail", async () => {
    const id = "store_torn_ro";
    writeJsonl(id, [msg("one")]);
    const p = sessionPath(id);
    writeFileSync(p, `${readFileSync(p, "utf-8")}{"type":"mess`, "utf-8");
    const before = readFileSync(p, "utf-8");
    const h = host(id, true);
    const image = await readSessionDiskImage(h, identity);
    expect(h.tornTailRepairs).toBe(0);
    expect(readFileSync(p, "utf-8")).toBe(before);
    // the torn fragment is skipped at parse time either way
    expect(image!.events.filter((e) => e.type === "message")).toHaveLength(1);
  });
});

describe("session-store corruption surfacing (B3)", () => {
  it("counts malformed lines instead of silently dropping them", async () => {
    const id = "store_corrupt1";
    writeJsonl(id, [msg("one"), '{"type":"mess', msg("two")]);
    // file ends with newline so the tail is NOT torn — the middle line is corrupt
    const h = host(id, true);
    const image = await readSessionDiskImage(h, identity);
    expect(image).not.toBeNull();
    expect(image!.corruptLines).toBe(1);
    expect(image!.events.filter((e) => e.type === "message")).toHaveLength(2);
    expect(image!.events.some((e) => e.type === "log_gap")).toBe(true);
  });

  it("counts envelope-invalid events (missing string type) as corrupt", async () => {
    const id = "store_corrupt2";
    writeJsonl(id, [msg("one"), JSON.stringify({ role: "user", content: "no type field" })]);
    const h = host(id, true);
    const image = await readSessionDiskImage(h, identity);
    expect(image!.corruptLines).toBe(1);
    expect(image!.events.filter((e) => e.type === "message")).toHaveLength(1);
    expect(image!.events.some((e) => e.type === "log_gap")).toBe(true);
  });

  it("flags non-monotonic schemaVersion sequences", async () => {
    const id = "store_corrupt3";
    const older = JSON.stringify({
      type: "message",
      role: "user",
      content: "old",
      schemaVersion: 1,
    });
    const newer = JSON.stringify({
      type: "message",
      role: "user",
      content: "new",
      schemaVersion: 2,
    });
    writeJsonl(id, [newer, older]);
    const h = host(id, true);
    const image = await readSessionDiskImage(h, identity);
    expect(image!.schemaVersionMonotonic).toBe(false);
  });

  it("reports monotonic for well-formed files", async () => {
    const id = "store_corrupt4";
    writeJsonl(id, [msg("one"), msg("two")]);
    const h = host(id, true);
    const image = await readSessionDiskImage(h, identity);
    expect(image!.schemaVersionMonotonic).toBe(true);
    expect(image!.corruptLines).toBe(0);
  });
});

describe("session migration chain integrity (B3)", () => {
  it("the shipped registry forms a complete chain to the current version", async () => {
    const { validateMigrationChain } = await import("@codepilot/session-store/migrate.js");
    expect(validateMigrationChain()).toEqual([]);
  });

  it("detects a gap in the chain", async () => {
    const { validateMigrationChain } = await import("@codepilot/session-store/migrate.js");
    const problems = validateMigrationChain(
      [
        { from: 0, to: 1, migrate: (e) => e },
        { from: 2, to: 3, migrate: (e) => e },
      ],
      3,
    );
    expect(problems.some((p) => p.includes("no migration leaves v1"))).toBe(true);
  });

  it("detects a forked chain", async () => {
    const { validateMigrationChain } = await import("@codepilot/session-store/migrate.js");
    const problems = validateMigrationChain(
      [
        { from: 0, to: 1, migrate: (e) => e },
        { from: 0, to: 2, migrate: (e) => e },
      ],
      2,
    );
    expect(problems.some((p) => p.includes("forked"))).toBe(true);
  });

  it("detects non-upward steps", async () => {
    const { validateMigrationChain } = await import("@codepilot/session-store/migrate.js");
    const problems = validateMigrationChain([{ from: 1, to: 0, migrate: (e) => e }], 1);
    expect(problems.some((p) => p.includes("strictly upward"))).toBe(true);
  });
});

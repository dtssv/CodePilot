// Golden corpus regression: fixture session files at each format version
// must read through the current pipeline into known-good output. When a new
// format version lands, its fixture joins this corpus — a migration that
// silently changes v0/v1 semantics fails here, not in a user's resume.

import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readSessionDiskImage } from "@codepilot/session-store/read.js";
import { SESSIONS_DIR, sessionPath } from "@codepilot/session-store/paths.js";
import { SESSION_FORMAT_VERSION } from "@codepilot/session-store/migrate.js";
import type { Event } from "../src/types.js";
import { join } from "node:path";

const identity = (events: Event[]): Event[] => events;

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

function stageFixture(name: string): string {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  const id = `golden_${name.replace(/\.jsonl$/, "")}`;
  copyFileSync(join(__dirname, "fixtures", "sessions", name), sessionPath(id));
  return id;
}

describe("session format golden corpus", () => {
  it("corpus covers every format version the migration chain can produce", () => {
    const files = readdirSync(join(__dirname, "fixtures", "sessions")).filter((f) => f.endsWith(".jsonl"));
    const versions = new Set(files.map((f) => Number(f.match(/^v(\d+)/)?.[1])));
    // the corpus must include a v0 file (chain origin) and the current version
    expect(versions.has(0)).toBe(true);
    expect(versions.has(SESSION_FORMAT_VERSION)).toBe(true);
  });

  it("v0 legacy plan statuses migrate to the v1 enum", async () => {
    const id = stageFixture("v0-legacy-plan.jsonl");
    const image = await readSessionDiskImage({ id, readOnly: true, tornTailRepairs: 0, artifacts: memoryArtifacts() }, identity);
    expect(image).not.toBeNull();
    const plan = image!.events.find((e) => e.type === "plan") as { steps: { status: string }[] } | undefined;
    expect(plan).toBeDefined();
    const statuses = plan!.steps.map((s) => s.status);
    // every legacy status lands inside the v1 enum
    for (const st of statuses) {
      expect(["pending", "in_progress", "completed"]).toContain(st);
    }
    // already-valid v1 status survives untouched
    expect(statuses[1]).toBe("in_progress");
    // migration stamps schemaVersion on unstamped events
    const msg = image!.events.find((e) => e.type === "message") as { schemaVersion?: number };
    expect(msg.schemaVersion).toBe(SESSION_FORMAT_VERSION);
    expect(image!.corruptLines).toBe(0);
  });

  it("v1 current-format file reads without migration damage", async () => {
    const id = stageFixture("v1-current.jsonl");
    const image = await readSessionDiskImage({ id, readOnly: true, tornTailRepairs: 0, artifacts: memoryArtifacts() }, identity);
    expect(image).not.toBeNull();
    expect(image!.corruptLines).toBe(0);
    expect(image!.schemaVersionMonotonic).toBe(true);
    const plan = image!.events.find((e) => e.type === "plan") as { steps: { status: string }[] };
    expect(plan.steps.map((s) => s.status)).toEqual(["completed", "pending"]);
    expect(image!.events).toHaveLength(2);
  });
});

import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { persistMigratedSessionFile } from "../src/migrateFile.js";
import { migrateSessionEvents } from "../src/migrate.js";
import { parseSessionLines } from "../src/forkMerge.js";
import { readSessionDiskImage } from "../src/read.js";
import { mkdirSync } from "node:fs";
import { SESSIONS_DIR, sessionPath } from "../src/paths.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

describe("persistMigratedSessionFile", () => {
  it("migrates the v0 historical sample to a new current-format file and keeps the original", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sess-mig-"));
    const path = join(dir, "s.jsonl");
    const original = readFileSync(join(fixtures, "v0-legacy.jsonl"), "utf-8");
    writeFileSync(path, original, "utf-8");
    const parsed = parseSessionLines(original);
    expect(parsed.formatVersion).toBe(0);
    const migrated = migrateSessionEvents(parsed.events, 0).events;
    await persistMigratedSessionFile(path, 0, migrated);
    const live = parseSessionLines(readFileSync(path, "utf-8"));
    expect(live.formatVersion).toBe(1);
    expect(live.events.some((e) => e.type === "plan" && e.steps?.[0]?.status === "pending")).toBe(true);
    expect(existsSync(`${path}.v0`)).toBe(true);
    expect(readFileSync(`${path}.v0`, "utf-8")).toBe(original);
  });

  it("is re-entrant when a leftover migrating file is present", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sess-mig-"));
    const path = join(dir, "s.jsonl");
    writeFileSync(path, `${JSON.stringify({ type: "message", role: "user", content: [] })}\n`, "utf-8");
    writeFileSync(`${path}.migrating`, "torn", "utf-8");
    const parsed = parseSessionLines(readFileSync(path, "utf-8"));
    const migrated = migrateSessionEvents(parsed.events, parsed.formatVersion).events;
    await persistMigratedSessionFile(path, parsed.formatVersion, migrated);
    expect(parseSessionLines(readFileSync(path, "utf-8")).formatVersion).toBe(1);
  });

  it("re-runs from the retained original after an interrupted switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sess-mig-"));
    const path = join(dir, "s.jsonl");
    const original = readFileSync(join(fixtures, "v0-legacy.jsonl"), "utf-8");
    writeFileSync(path, original, "utf-8");
    writeFileSync(`${path}.v0`, original, "utf-8");
    writeFileSync(`${path}.migrating`, `${JSON.stringify({ type: "format", version: 1 })}\n`, "utf-8");
    const parsed = parseSessionLines(original);
    const migrated = migrateSessionEvents(parsed.events, 0).events;
    await persistMigratedSessionFile(path, 0, migrated);
    expect(parseSessionLines(readFileSync(path, "utf-8")).events.length).toBe(migrated.length);
    expect(readFileSync(`${path}.v0`, "utf-8")).toBe(original);
  });

  it("write-open rewrites a v0 file to the current format and keeps the original", async () => {
    const id = "store_migrate_write";
    mkdirSync(SESSIONS_DIR, { recursive: true });
    const path = sessionPath(id);
    const original = readFileSync(join(fixtures, "v0-legacy.jsonl"), "utf-8");
    writeFileSync(path, original, "utf-8");
    const image = await readSessionDiskImage(
      {
        id,
        readOnly: false,
        tornTailRepairs: 0,
        artifacts: {
          write: async () => "ref",
          read: async () => "",
          size: async () => null,
        },
      },
      (events) => events,
    );
    expect(image).not.toBeNull();
    expect(parseSessionLines(readFileSync(path, "utf-8")).formatVersion).toBe(1);
    expect(readFileSync(`${path}.v0`, "utf-8")).toBe(original);
  });

  it("read-only open migrates in memory and leaves the v0 file untouched", async () => {
    const id = "store_migrate_ro";
    mkdirSync(SESSIONS_DIR, { recursive: true });
    const path = sessionPath(id);
    const original = readFileSync(join(fixtures, "v0-legacy.jsonl"), "utf-8");
    writeFileSync(path, original, "utf-8");
    const image = await readSessionDiskImage(
      {
        id,
        readOnly: true,
        tornTailRepairs: 0,
        artifacts: {
          write: async () => "ref",
          read: async () => "",
          size: async () => null,
        },
      },
      (events) => events,
    );
    expect(image).not.toBeNull();
    expect(readFileSync(path, "utf-8")).toBe(original);
    expect(existsSync(`${path}.v0`)).toBe(false);
  });
});

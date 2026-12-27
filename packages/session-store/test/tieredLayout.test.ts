import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pruneEmptyTierDirs, resolveSessionDir, scanSessionsDirSync, sessionDateParts, tieredSessionDir } from "@codepilot/session-store/paths.js";

function freshRoot(): string {
  return mkdtempSync(join(tmpdir(), "codepilot-tiered-"));
}

/** A standard generated id: ISO timestamp with `:`/`.` dashed, plus hex suffix. */
const TIMESTAMPED = "2026-05-21T07-30-00-000Z_ab12cd34";

describe("sessionDateParts", () => {
  it("extracts the date from a standard generated id", () => {
    expect(sessionDateParts(TIMESTAMPED)).toEqual({
      y: "2026",
      m: "05",
      d: "21",
    });
  });

  it("returns null for caller-chosen ids without an ISO prefix", () => {
    expect(sessionDateParts("test-session-1")).toBeNull();
    expect(sessionDateParts("2026-05-21")).toBeNull(); // date alone, no T
  });
});

describe("resolveSessionDir", () => {
  it("resolves a not-yet-created timestamped session to its tiered dir", () => {
    const root = freshRoot();
    expect(resolveSessionDir(TIMESTAMPED, root)).toBe(join(root, "2026", "05", "21"));
  });

  it("keeps a legacy flat transcript in the root even though the id is timestamped", () => {
    const root = freshRoot();
    writeFileSync(join(root, `${TIMESTAMPED}.jsonl`), "{}\n");
    expect(resolveSessionDir(TIMESTAMPED, root)).toBe(root);
  });

  it("keeps a legacy cold flat transcript in the root", () => {
    const root = freshRoot();
    writeFileSync(join(root, `${TIMESTAMPED}.jsonl.br`), "br");
    expect(resolveSessionDir(TIMESTAMPED, root)).toBe(root);
  });

  it("resolves a tiered transcript to its tiered dir", () => {
    const root = freshRoot();
    const tiered = join(root, "2026", "05", "21");
    mkdirSync(tiered, { recursive: true });
    writeFileSync(join(tiered, `${TIMESTAMPED}.jsonl`), "{}\n");
    expect(resolveSessionDir(TIMESTAMPED, root)).toBe(tiered);
  });

  it("resolves ids without a date prefix to the flat root", () => {
    const root = freshRoot();
    expect(resolveSessionDir("test-session-1", root)).toBe(root);
    expect(tieredSessionDir("test-session-1", root)).toBeNull();
  });
});

describe("scanSessionsDirSync", () => {
  it("discovers live and cold transcripts across both layouts", () => {
    const root = freshRoot();
    // Flat legacy pair.
    writeFileSync(join(root, "legacy-flat.jsonl"), "{}\n");
    writeFileSync(join(root, "legacy-cold.jsonl.br"), "br");
    // Tiered transcript.
    const tiered = join(root, "2026", "05", "21");
    mkdirSync(tiered, { recursive: true });
    writeFileSync(join(tiered, `${TIMESTAMPED}.jsonl`), "{}\n");
    // Junk that must be ignored: sidecars, non-tier directories, odd files.
    writeFileSync(join(root, "legacy-flat.title"), "t");
    writeFileSync(join(root, "notes.txt"), "x");
    mkdirSync(join(root, "20"), { recursive: true }); // not a year dir
    mkdirSync(join(root, "2026", "05x"), { recursive: true }); // not a month dir

    const entries = scanSessionsDirSync(root);
    const byId = new Map(entries.map((e) => [e.id, e]));
    expect(byId.size).toBe(3);
    expect(byId.get("legacy-flat")).toMatchObject({
      cold: false,
      layered: false,
    });
    expect(byId.get("legacy-cold")).toMatchObject({
      cold: true,
      layered: false,
    });
    expect(byId.get(TIMESTAMPED)).toMatchObject({
      cold: false,
      layered: true,
      path: join(tiered, `${TIMESTAMPED}.jsonl`),
    });
  });

  it("prefers the flat copy when a transcript exists in both layouts", () => {
    const root = freshRoot();
    writeFileSync(join(root, `${TIMESTAMPED}.jsonl`), "{}\n");
    const tiered = join(root, "2026", "05", "21");
    mkdirSync(tiered, { recursive: true });
    writeFileSync(join(tiered, `${TIMESTAMPED}.jsonl`), "{}\n");

    const entries = scanSessionsDirSync(root).filter((e) => e.id === TIMESTAMPED);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.layered).toBe(false);
  });

  it("returns an empty list when the root does not exist", () => {
    expect(scanSessionsDirSync(join(freshRoot(), "missing"))).toEqual([]);
  });
});

describe("pruneEmptyTierDirs", () => {
  it("removes the empty day/month/year chain but never the root", () => {
    const root = freshRoot();
    const tiered = join(root, "2026", "05", "21");
    mkdirSync(tiered, { recursive: true });
    pruneEmptyTierDirs(TIMESTAMPED, root);
    expect(existsSync(tiered)).toBe(false);
    expect(existsSync(join(root, "2026", "05"))).toBe(false);
    expect(existsSync(join(root, "2026"))).toBe(false);
    expect(existsSync(root)).toBe(true);
  });

  it("stops at the first non-empty directory", () => {
    const root = freshRoot();
    const tiered = join(root, "2026", "05", "21");
    mkdirSync(tiered, { recursive: true });
    writeFileSync(join(root, "2026", "05", "other.jsonl"), "{}\n");
    pruneEmptyTierDirs(TIMESTAMPED, root);
    // The day dir is empty and goes; month/year stay because of the sibling.
    expect(existsSync(tiered)).toBe(false);
    expect(existsSync(join(root, "2026", "05"))).toBe(true);
  });

  it("is a no-op for ids without a date prefix", () => {
    const root = freshRoot();
    expect(() => pruneEmptyTierDirs("test-session-1", root)).not.toThrow();
  });
});

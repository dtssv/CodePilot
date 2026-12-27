import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseSessionLines } from "../src/forkMerge.js";
import { _setColdStorageCrashForTests, freezeSession, isSessionCold, readColdSessionText, thawSession, type ColdStorageStep } from "../src/compression.js";
import { compressedSessionPath, sessionPath } from "../src/paths.js";
import { compressColdSessions } from "../src/sessionHousekeeping.js";
import { acquireSessionLock, sessionLockPath } from "../src/sessionLock.js";
import type { CodepilotConfig } from "@codepilot/contracts/config.js";

afterEach(() => {
  _setColdStorageCrashForTests(undefined);
});

describe("damaged session logs", () => {
  it("keeps intact events on both sides of deleted, truncated, and garbled lines", () => {
    const kept = [
      JSON.stringify({
        type: "message",
        id: "a",
        role: "user",
        content: "left",
      }),
      JSON.stringify({
        type: "message",
        id: "b",
        role: "assistant",
        content: "right",
      }),
    ];
    const cases = [
      `${kept[0]}\n\n${kept[1]}\n`,
      `${kept[0]}\n{"type":"message","id":"torn"\n${kept[1]}\n`,
      `${kept[0]}\nnot-json\n${kept[1]}\n`,
      `${kept[0]}\n${kept[1]!.slice(0, 12)}`,
    ];
    for (const text of cases) {
      const parsed = parseSessionLines(`${JSON.stringify({ type: "format", version: 1 })}\n${text}`);
      const ids = parsed.events.filter((e) => e.type === "message").map((e) => (e as { id?: string }).id);
      expect(ids[0]).toBe("a");
      if (text.includes('"b"')) expect(ids).toContain("b");
      if (parsed.corruptLines > 0) {
        expect(parsed.events.some((e) => e.type === "log_gap")).toBe(true);
      }
    }
  });

  it("keeps every intact event after random deletes, truncations, and garbled lines", () => {
    const events = Array.from({ length: 24 }, (_, i) =>
      JSON.stringify({
        type: "message",
        id: `e${i}`,
        role: i % 2 === 0 ? "user" : "assistant",
        content: `body-${i}`,
      }),
    );
    let seed = 0xc0ffee;
    const rand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x1_0000_0000;
    };
    for (let trial = 0; trial < 40; trial++) {
      const lines = [...events];
      const damaged = new Set<number>();
      const hits = 1 + Math.floor(rand() * 4);
      for (let h = 0; h < hits; h++) {
        const idx = Math.floor(rand() * lines.length);
        const kind = Math.floor(rand() * 3);
        if (kind === 0) lines[idx] = "";
        else if (kind === 1) lines[idx] = lines[idx]!.slice(0, Math.max(1, Math.floor(lines[idx]!.length / 3)));
        else lines[idx] = "not-json";
        damaged.add(idx);
      }
      const text = `${JSON.stringify({ type: "format", version: 1 })}\n${lines.join("\n")}\n`;
      const parsed = parseSessionLines(text);
      const ids = new Set(parsed.events.filter((e) => e.type === "message").map((e) => (e as { id?: string }).id));
      for (let i = 0; i < events.length; i++) {
        if (!damaged.has(i)) expect(ids.has(`e${i}`)).toBe(true);
      }
    }
  });
});

describe("cold storage crash points", () => {
  const steps: ColdStorageStep[] = ["wrote-temp", "synced-temp", "verified", "replaced", "synced-dir", "removed-source"];

  function seed(id: string, text: string): void {
    const path = sessionPath(id);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }

  async function readable(id: string): Promise<string | null> {
    if (existsSync(sessionPath(id))) return readFileSync(sessionPath(id), "utf-8");
    return readColdSessionText(id);
  }

  it("never loses the session when freeze crashes at any step", async () => {
    const text = `${JSON.stringify({ type: "format", version: 1 })}\n${JSON.stringify({ type: "message", id: "m1", role: "user", content: "keep" })}\n`;
    for (const step of steps) {
      const id = `cold-freeze-${step}`;
      seed(id, text);
      _setColdStorageCrashForTests(step);
      await expect(freezeSession(id)).rejects.toThrow(/injected cold-storage crash/);
      expect(await readable(id)).toBe(text);
      rmSync(sessionPath(id), { force: true });
      rmSync(compressedSessionPath(id), { force: true });
    }
  });

  it("never loses the session when thaw crashes at any step", async () => {
    const text = `${JSON.stringify({ type: "format", version: 1 })}\n${JSON.stringify({ type: "message", id: "m1", role: "user", content: "keep" })}\n`;
    for (const step of steps) {
      const id = `cold-thaw-${step}`;
      seed(id, text);
      expect(await freezeSession(id)).toBe(true);
      _setColdStorageCrashForTests(step);
      await expect(thawSession(id)).rejects.toThrow(/injected cold-storage crash/);
      expect(await readable(id)).toBe(text);
      rmSync(sessionPath(id), { force: true });
      rmSync(compressedSessionPath(id), { force: true });
    }
  });
});

describe("cold storage permissions and housekeeping lock liveness", () => {
  const text = `${JSON.stringify({ type: "format", version: 1 })}\n${JSON.stringify({ type: "message", id: "m1", role: "user", content: "keep" })}\n`;
  const cleanup: string[] = [];
  const freshId = (tag: string): string => {
    const id = `cold-perm-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    cleanup.push(id);
    return id;
  };
  const seed = (id: string): void => {
    const path = sessionPath(id);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const backdate = (path: string): void => {
    const t = new Date(Date.now() - 100 * 24 * 60 * 60 * 1000);
    utimesSync(path, t, t);
  };
  const cfg = (coldCompress = true): CodepilotConfig => ({ sessions: { coldCompress, coldCompressAfterDays: 30 } }) as unknown as CodepilotConfig;

  afterEach(() => {
    for (const id of cleanup.splice(0)) {
      for (const path of [sessionPath(id), compressedSessionPath(id), `${sessionPath(id)}.tmp`, `${compressedSessionPath(id)}.tmp`, sessionLockPath(id)]) {
        rmSync(path, { force: true });
      }
    }
  });

  it("freeze and thaw keep temp/cold/plain files owner-only", async (ctx) => {
    if (process.platform === "win32") ctx.skip();
    const id = freshId("mode");
    seed(id);
    const coldTmp = `${compressedSessionPath(id)}.tmp`;
    writeFileSync(coldTmp, "stale-temp");
    chmodSync(coldTmp, 0o644);

    expect(await freezeSession(id)).toBe(true);
    expect(statSync(compressedSessionPath(id)).mode & 0o777).toBe(0o600);

    const liveTmp = `${sessionPath(id)}.tmp`;
    writeFileSync(liveTmp, "stale-temp");
    chmodSync(liveTmp, 0o644);
    expect(await thawSession(id)).toBe(true);
    expect(statSync(sessionPath(id)).mode & 0o777).toBe(0o600);
  });

  it("cold compression ignores a stale lock file left by a dead writer", async () => {
    const id = freshId("stale");
    seed(id);
    backdate(sessionPath(id));
    writeFileSync(sessionLockPath(id), JSON.stringify({ pid: 999_999, acquiredAt: Date.now(), lockKind: "kernel", leaseId: "stale" }));
    const r = await compressColdSessions({ config: cfg() });
    expect(r.compressed).toContain(id);
    expect(await isSessionCold(id)).toBe(true);
  });

  it("cold compression skips a session held by a live writer lock", async () => {
    const id = freshId("live");
    seed(id);
    backdate(sessionPath(id));
    const lease = acquireSessionLock(id);
    try {
      const r = await compressColdSessions({ config: cfg() });
      expect(r.compressed).not.toContain(id);
      expect(await isSessionCold(id)).toBe(false);
      expect(existsSync(sessionPath(id))).toBe(true);
    } finally {
      lease.release();
    }
  });
});

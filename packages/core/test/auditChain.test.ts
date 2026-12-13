// Audit hash chain: appends verify clean; edits, reordering, insertion, and
// deletion of chained lines are all detected; legacy/torn lines are tolerated.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AuditLogger, verifyAuditChain } from "@codepilot/telemetry/audit.js";

describe("audit hash chain", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function make(): { dir: string; file: string; log: AuditLogger } {
    const dir = mkdtempSync(join(tmpdir(), "audit-chain-"));
    dirs.push(dir);
    const file = join(dir, "2026-01-01.jsonl");
    return { dir, file, log: new AuditLogger("sess_test", { file }) };
  }

  async function writeTwo(log: AuditLogger): Promise<void> {
    log.onEvent({
      type: "tool_call",
      id: "tc1",
      name: "bash",
      input: { command: "ls" },
    } as never);
    log.onEvent({
      type: "tool_result",
      id: "tc1",
      content: "ok",
    } as never);
    await log.flushWrites();
  }

  it("fresh appends chain and verify clean", async () => {
    const { dir, log } = make();
    await writeTwo(log);
    const reports = await verifyAuditChain({ dir });
    expect(reports).toHaveLength(1);
    const r = reports[0]!;
    expect(r.ok).toBe(true);
    expect(r.verified).toBe(2);
    expect(r.firstBreak).toBeUndefined();
    const lines = readFileSync(join(dir, r.file), "utf8").trim().split("\n");
    const recs = lines.map((l) => JSON.parse(l));
    expect(recs[0].seq).toBe(1);
    expect(recs[1].seq).toBe(2);
    expect(recs[1].chain).not.toBe(recs[0].chain);
  });

  it("two loggers on one file share a single sequence", async () => {
    const { dir, file } = make();
    const a = new AuditLogger("sess_a", { file });
    const b = new AuditLogger("sess_b", { file });
    await writeTwo(a);
    await writeTwo(b);
    const r = (await verifyAuditChain({ dir }))[0]!;
    expect(r.ok).toBe(true);
    expect(r.verified).toBe(4);
  });

  it("detects an edited record", async () => {
    const { dir, file, log } = make();
    await writeTwo(log);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const rec = JSON.parse(lines[0]!);
    rec.input = "rm -rf /";
    lines[0] = JSON.stringify(rec);
    writeFileSync(file, lines.join("\n") + "\n");
    const r = (await verifyAuditChain({ dir }))[0]!;
    expect(r.ok).toBe(false);
    expect(r.firstBreak?.line).toBe(1);
  });

  it("detects a deleted middle record", async () => {
    const { dir, file, log } = make();
    await writeTwo(log);
    await writeTwo(log);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    lines.splice(1, 1);
    writeFileSync(file, lines.join("\n") + "\n");
    const r = (await verifyAuditChain({ dir }))[0]!;
    expect(r.ok).toBe(false);
    expect(r.firstBreak).toBeTruthy();
  });

  it("detects reordered records", async () => {
    const { dir, file, log } = make();
    await writeTwo(log);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    [lines[0], lines[1]] = [lines[1]!, lines[0]!];
    writeFileSync(file, lines.join("\n") + "\n");
    const r = (await verifyAuditChain({ dir }))[0]!;
    expect(r.ok).toBe(false);
  });

  it("legacy chainless lines are tolerated but counted", async () => {
    const { dir, file, log } = make();
    writeFileSync(file, JSON.stringify({ ts: "x", sessionId: "s", type: "compaction" }) + "\n");
    await writeTwo(log);
    const r = (await verifyAuditChain({ dir }))[0]!;
    expect(r.ok).toBe(true);
    expect(r.legacy).toBe(1);
    expect(r.verified).toBe(2);
  });

  it("recovers the chain position from the file tail on a fresh path", async () => {
    const { dir, file, log } = make();
    await writeTwo(log);
    // Copy the chained bytes to a path this process has never written: the
    // next append must recover seq/chain from the file tail, not memory.
    const copy = join(dir, "2026-01-02.jsonl");
    writeFileSync(copy, readFileSync(file, "utf8"));
    const second = new AuditLogger("sess_resume", { file: copy });
    await writeTwo(second);
    const lines = readFileSync(copy, "utf8").trim().split("\n");
    const seqs = lines.map((l) => JSON.parse(l).seq);
    expect(seqs).toEqual([1, 2, 3, 4]);
    const r = (await verifyAuditChain({ dir })).find((x) => x.file === "2026-01-02.jsonl")!;
    expect(r.ok).toBe(true);
    expect(r.verified).toBe(4);
  });
});

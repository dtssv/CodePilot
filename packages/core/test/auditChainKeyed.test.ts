// The keyed chain generation: HMAC-SHA256 under a user-level key stored
// outside the audit dir. Tampering by recomputing the public hash fails;
// downgrading a keyed tail to the bare scheme is itself a verification break.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  chainedAppend,
  hashRecord,
  isKeyedChain,
  type AuditRecord,
} from "@codepilot/telemetry/auditChain.js";
import { verifyAuditChain } from "@codepilot/telemetry/auditVerify.js";

function rec(sessionId: string, message: string): AuditRecord {
  return { ts: new Date().toISOString(), sessionId, type: "error", message };
}

async function writeThree(dir: string): Promise<string> {
  const file = join(dir, "2026-01-01.jsonl");
  await chainedAppend(file, rec("s", "one"));
  await chainedAppend(file, rec("s", "two"));
  await chainedAppend(file, rec("s", "three"));
  return file;
}

describe("keyed audit chain", () => {
  it("new appends carry the self-describing keyed scheme and verify clean", async () => {
    const dir = mkdtempSync(join(tmpdir(), "audk-"));
    const file = await writeThree(dir);
    const lines = (await readFile(file, "utf-8")).trim().split("\n");
    for (const line of lines) {
      expect(isKeyedChain((JSON.parse(line) as AuditRecord).chain!)).toBe(true);
    }
    const reports = await verifyAuditChain({ dir });
    expect(reports[0]!.ok).toBe(true);
    expect(reports[0]!.verified).toBe(3);
  });

  it("naive recompute forgery fails: bare-scheme rewrite of a keyed tail is a downgrade break", async () => {
    const dir = mkdtempSync(join(tmpdir(), "audk-"));
    const file = await writeThree(dir);
    // Attacker edits line 2 and recomputes the tail with the PUBLIC unkeyed
    // hash — exactly what works against an unkeyed chain.
    const lines = (await readFile(file, "utf-8")).trim().split("\n").map((l) => JSON.parse(l) as AuditRecord);
    lines[1]!.message = "forged";
    let chain = lines[0]!.chain!;
    let seq = lines[0]!.seq!;
    for (let i = 1; i < lines.length; i++) {
      const r = lines[i]!;
      seq += 1;
      r.seq = seq;
      r.chain = hashRecord(chain, { ...r, chain: undefined } as AuditRecord);
      chain = r.chain;
    }
    await writeFile(file, lines.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const reports = await verifyAuditChain({ dir });
    expect(reports[0]!.ok).toBe(false);
    expect(reports[0]!.firstBreak?.reason).toContain("downgrade");
  });

  it("editing a keyed record without the key breaks verification at that line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "audk-"));
    const file = await writeThree(dir);
    const text = await readFile(file, "utf-8");
    await writeFile(file, text.replace('"two"', '"forged"'));
    const reports = await verifyAuditChain({ dir });
    expect(reports[0]!.ok).toBe(false);
    expect(reports[0]!.firstBreak?.reason).toContain("hash mismatch");
  });
});

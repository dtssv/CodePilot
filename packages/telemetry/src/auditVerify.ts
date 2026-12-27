// Audit chain verification and reading. Recomputes every chain with the
// format definition in auditChain.ts; legacy and torn lines are tolerated
// but counted, a chained line violating its position is a break.

import { readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { auditDir, hashRecord, type AuditRecord, hashRecordKeyed, isKeyedChain, loadAuditChainKey } from "./auditChain.js";

/** Per-file chain verification verdict. */
interface AuditChainReport {
  file: string;
  lines: number;
  /** Lines carrying chain fields whose hashes verified in order. */
  verified: number;
  /** Chainless lines written before chaining existed (verifiable-in-principle: no). */
  legacy: number;
  /** Unparseable lines — possible crash tears, possible tampering; always reported. */
  torn: number;
  ok: boolean;
  /** 1-based line number of the first chain violation, when any. */
  firstBreak?: { line: number; reason: string } | undefined;
}

/**
 * Recompute every chain in the audit directory and report violations. Legacy
 * and torn lines are tolerated but counted; a chained line whose hash does not
 * match its position — edited, reordered, or inserted — is a break. `ok` is
 * true when no chained line violates the chain (legacy/torn lines do not fail
 * verification on their own).
 */

export async function verifyAuditChain(opts: { dir?: string | undefined } = {}): Promise<AuditChainReport[]> {
  const dir = opts.dir ?? auditDir();
  if (!existsSync(dir)) return [];
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl")).sort();
  } catch {
    return [];
  }
  const reports: AuditChainReport[] = [];
  for (const f of files) {
    const report: AuditChainReport = {
      file: f,
      lines: 0,
      verified: 0,
      legacy: 0,
      torn: 0,
      ok: true,
    };
    let text: string;
    try {
      text = await readFile(join(dir, f), "utf-8");
    } catch {
      continue;
    }
    let expectSeq = 0;
    let chain = "genesis";
    let sawKeyed = false;
    const key = await loadAuditChainKey();
    const linesArr = text.split("\n");
    for (let i = 0; i < linesArr.length; i++) {
      const line = linesArr[i]!;
      if (!line.trim()) continue;
      report.lines++;
      let rec: AuditRecord;
      try {
        rec = JSON.parse(line) as AuditRecord;
      } catch {
        report.torn++;
        continue;
      }
      if (typeof rec.seq !== "number" || typeof rec.chain !== "string") {
        report.legacy++;
        continue;
      }
      const keyed = isKeyedChain(rec.chain);
      const body = { ...rec, chain: undefined } as AuditRecord;
      const expect = keyed ? hashRecordKeyed(chain, body, key) : hashRecord(chain, body);
      if (!keyed && sawKeyed) {
        if (!report.firstBreak)
          report.firstBreak = {
            line: i + 1,
            reason: "scheme downgrade — bare chain after keyed records (forged tail)",
          };
        report.ok = false;
      } else if (rec.seq !== expectSeq + 1) {
        if (!report.firstBreak)
          report.firstBreak = {
            line: i + 1,
            reason: `seq ${rec.seq} follows ${expectSeq}`,
          };
        report.ok = false;
      } else if (rec.chain !== expect) {
        if (!report.firstBreak)
          report.firstBreak = {
            line: i + 1,
            reason: "hash mismatch — record edited, reordered, or inserted",
          };
        report.ok = false;
      } else {
        report.verified++;
      }
      if (keyed) sawKeyed = true;
      expectSeq = rec.seq;
      chain = rec.chain;
    }
    reports.push(report);
  }
  return reports;
}

/**
 * Read audit records, newest-day first by default. Used for export / review.
 * `sessionId` filters to one session; `limit` caps the returned count.
 */

export async function readAuditLog(
  opts: { dir?: string | undefined; sessionId?: string | undefined; limit?: number | undefined } = {},
): Promise<AuditRecord[]> {
  const dir = opts.dir ?? auditDir();
  if (!existsSync(dir)) return [];
  let files: string[];
  try {
    files = (await readdir(dir))
      .filter((f) => f.endsWith(".jsonl"))
      .sort()
      .reverse();
  } catch {
    return [];
  }
  const out: AuditRecord[] = [];
  for (const f of files) {
    let text: string;
    try {
      text = await readFile(join(dir, f), "utf-8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let rec: AuditRecord;
      try {
        rec = JSON.parse(line) as AuditRecord;
      } catch {
        continue; // tolerate a torn final line
      }
      if (opts.sessionId && rec.sessionId !== opts.sessionId) continue;
      out.push(rec);
      if (opts.limit && out.length >= opts.limit) return out;
    }
  }
  return out;
}

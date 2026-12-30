#!/usr/bin/env node
// Mutation-check runner: applies curated mutations one at a time inside a
// disposable clone of the source tree and verifies the named test file fails
// with the named assertion context. The working tree is never touched.
//
// Verdicts per mutation:
//   killed    — the test run fails and prints expectFail (the suite notices)
//   survived  — the test run passes (coverage-without-assertion gap)
//   elsewhere — the run fails without expectFail (indeterminate)
//   baseline  — the unmutated baseline itself failed (environment problem)
//
// Exit 0 only when every mutation is killed.
//
// Usage:
//   node scripts/mutation-check.mjs [--filter=<name>]
//   node scripts/mutation-check.mjs --validate       only check that records still match
//   node scripts/mutation-check.mjs --changed=<ref>  only records touched since <ref>

import { execFileSync, execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, symlinkSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const filter = process.argv.find((a) => a.startsWith("--filter="))?.slice("--filter=".length);
const changedSince = process.argv.find((a) => a.startsWith("--changed="))?.slice("--changed=".length);
const validateOnly = process.argv.includes("--validate");
const timeoutMs = 150_000;

async function loadRecords() {
  const dir = join(root, "scripts", "mutations");
  const all = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort()) {
    const mod = await import(pathToFileURL(join(dir, f)).href);
    all.push(...mod.default.map((r) => ({ ...r, source: `scripts/mutations/${f}` })));
  }
  return filter ? all.filter((r) => r.name.includes(filter)) : all;
}

function touchedSince(records, ref) {
  const names = execFileSync("git", ["diff", "--name-only", ref], { cwd: root, encoding: "utf8" });
  const changed = new Set(names.split("\n").filter(Boolean));
  return records.filter((r) => changed.has(r.file) || changed.has(r.test) || changed.has(r.source));
}

function stageCopy() {
  const tmp = mkdtempSync(join(tmpdir(), "cpmut-"));
  execFileSync("rsync", [
    "-a",
    "--exclude", "dist/",
    "--exclude", "coverage/",
    join(root, "packages") + "/",
    join(tmp, "packages") + "/",
  ], { stdio: "pipe" });
  for (const f of ["package.json", "tsconfig.base.json"]) {
    writeFileSync(join(tmp, f), readFileSync(join(root, f)));
  }
  // Test setup files import from scripts/, so the copy needs all of it.
  execFileSync("rsync", ["-a", "--exclude", ".*", join(root, "scripts") + "/", join(tmp, "scripts") + "/"], {
    stdio: "pipe",
  });
  symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir");
  return tmp;
}

async function runTest(copyRoot, testRel) {
  const pkgDir = join(copyRoot, testRel.split("/").slice(0, 2).join("/"));
  const vitest = join(root, "node_modules", "vitest", "dist", "cli.js");
  const rel = testRel.split("/").slice(2).join("/");
  try {
    const { stdout, stderr } = await execFileP(
      process.execPath,
      [vitest, "run", rel],
      {
        cwd: pkgDir,
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, CODEPILOT_TEST_FORKS: "1", CI: "1" },
      },
    );
    return { pass: true, output: stripAnsi(stdout + stderr) };
  } catch (err) {
    return { pass: false, output: stripAnsi(String(err.stdout ?? "") + String(err.stderr ?? "") + String(err.message ?? "")) };
  }
}

function stripAnsi(text) {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

// A failing baseline is the whole story of the run. Keeping the head names the
// first failure and any setup/load error; the tail only holds the last failing
// test's closing assertion and hides episodes 1..n.
function baselineDetail(output) {
  const body = output
    .split("\n")
    .filter((line) => !line.includes("✓") && !line.includes("✔"))
    .join("\n")
    .trim();
  return body.slice(0, 600);
}

function applyMutation(copyRoot, rec, revert) {
  const p = join(copyRoot, rec.file);
  const original = readFileSync(p, "utf-8");
  const src = original.replace(/\r\n/g, "\n");
  if (revert === undefined) {
    const hits = src.split(rec.find.replace(/\r\n/g, "\n")).length - 1;
    if (hits !== 1) return { ok: false, error: `find string occurs ${hits} times (need exactly 1)` };
    writeFileSync(p, src.replace(rec.find.replace(/\r\n/g, "\n"), rec.replace));
    return { ok: true, original };
  }
  writeFileSync(p, revert);
  return { ok: true };
}

function validateRecords(records) {
  const problems = [];
  for (const rec of records) {
    for (const [kind, rel] of [["mutation target", rec.file], ["test", rec.test]]) {
      const path = join(root, rel);
      if (!existsSync(path)) {
        problems.push(`${rec.name}: ${kind} ${rel} does not exist`);
        continue;
      }
      if (kind === "mutation target") {
        const src = readFileSync(path, "utf8");
        const hits = src.split(rec.find).length - 1;
        if (hits !== 1) problems.push(`${rec.name}: find string occurs ${hits} times in ${rel} (need exactly 1)`);
      }
    }
  }
  return problems;
}

async function main() {
  let records = await loadRecords();
  if (records.length === 0) {
    console.error("no mutation records matched");
    process.exit(2);
  }
  const recordProblems = validateRecords(records);
  if (recordProblems.length > 0) {
    console.error(`mutation records are stale:\n  ${recordProblems.join("\n  ")}`);
    process.exit(2);
  }
  if (validateOnly) {
    console.log(`${records.length} mutation records match the source`);
    return;
  }
  if (changedSince) {
    records = touchedSince(records, changedSince);
    if (records.length === 0) {
      console.log(`no mutation record is affected by changes since ${changedSince}`);
      return;
    }
  }
  console.error(`staging source copy…`);
  const copy = stageCopy();
  const results = [];
  const baselines = new Map();
  try {
    const testFiles = [...new Set(records.map((r) => r.test))];
    for (const tf of testFiles) {
      process.stderr.write(`baseline ${tf}… `);
      const r = await runTest(copy, tf);
      baselines.set(tf, r);
      console.error(r.pass ? "ok" : "FAILED");
    }
    for (const rec of records) {
      const base = baselines.get(rec.test);
      if (!base.pass) {
        results.push({ rec, verdict: "baseline", detail: `unmutated baseline fails: ${baselineDetail(base.output)}` });
        continue;
      }
      // The default reporter prints every passing title. Needles taken from
      // those titles ("parent prefix before") are not a leaked assertion.
      const baselineBody = base.output
        .split("\n")
        .filter((line) => !line.includes("✓") && !line.includes("✔"))
        .join("\n");
      if (baselineBody.includes(rec.expectFail)) {
        results.push({ rec, verdict: "elsewhere", detail: "expectFail text already printed by the passing baseline" });
        continue;
      }
      const applied = applyMutation(copy, rec);
      if (!applied.ok) {
        results.push({ rec, verdict: "elsewhere", detail: applied.error });
        continue;
      }
      process.stderr.write(`mutant ${rec.name}… `);
      const r = await runTest(copy, rec.test);
      applyMutation(copy, rec, applied.original);
      let verdict;
      if (!r.pass && r.output.includes(rec.expectFail)) verdict = "killed";
      else if (r.pass) verdict = "survived";
      else verdict = "elsewhere";
      console.error(verdict);
      results.push({ rec, verdict, detail: verdict === "killed" ? "" : r.output.slice(-600) });
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
  let bad = 0;
  console.log("\nmutation check results:");
  for (const { rec, verdict, detail } of results) {
    const mark = verdict === "killed" ? "killed   " : verdict === "survived" ? "SURVIVED " : verdict.toUpperCase().padEnd(8);
    if (verdict !== "killed") {
      bad++;
      const one = (detail ?? "").replace(/\s+/g, " ").slice(0, 300);
      console.log(`::error::mutation ${rec.name}: ${verdict}${one ? ` — ${one}` : ""}`);
    }
    console.log(`  ${mark} ${rec.name} (${rec.file})`);
    if (verdict !== "killed" && detail) console.log(`    ${detail.split("\n").filter(Boolean).slice(-4).join("\n    ")}`);
  }
  console.log(`\n${results.length - bad}/${results.length} mutants killed`);
  process.exit(bad === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(2);
});

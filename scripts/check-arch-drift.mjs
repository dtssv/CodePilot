// Architecture-declaration drift gate: AGENTS.md is the
// declared architecture map, and it must not drift from disk silently.
//
// Direction A (hard fail): a backticked `packages/<name>` / `apps/<name>`
//   claim in AGENTS.md whose directory does not exist. Stale claims are never
//   acceptable — the doc is instructions for agents, wrong directions corrupt
//   every downstream decision.
// Direction B (ratchet): a package/app directory on disk that no backtick in
//   AGENTS.md claims. Existing gaps are baselined; NEW undocumented dirs fail
//   the gate. Burn down with doc updates and bank with `--update`, same
//   conscious-act discipline as the other ratchets.
//
// Self-tests on a temp fixture on every run, same rationale as the arch gate.

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const BASELINE = join(root, "scripts", "arch-drift-baseline.json");
const DOC = join(root, "AGENTS.md");

const CLAIM_RE = /`(packages|apps)\/([A-Za-z0-9._-]+)`/g;
const PATH_CLAIM_RE = /`((?:packages|apps|scripts|docs)\/[^`\s*]+)`/g;

function claimedDirs(docText) {
  const claims = new Set();
  for (const m of docText.matchAll(CLAIM_RE)) {
    claims.add(`${m[1]}/${m[2]}`);
  }
  return claims;
}

function diskDirs(baseDir) {
  const out = [];
  for (const group of ["packages", "apps"]) {
    const groupDir = join(baseDir, group);
    if (!existsSync(groupDir)) continue;
    for (const e of readdirSync(groupDir)) {
      const p = join(groupDir, e);
      if (statSync(p).isDirectory() && !e.startsWith(".")) out.push(`${group}/${e}`);
    }
  }
  return out;
}

function claimedPaths(docText) {
  const claims = new Set();
  for (const m of docText.matchAll(PATH_CLAIM_RE)) {
    claims.add(m[1].replace(/[.,;:]+$/, ""));
  }
  return claims;
}

function evaluate(baseDir, docText) {
  const claims = claimedDirs(docText);
  const disk = diskDirs(baseDir);
  const staleClaims = [...claims].filter((c) => !existsSync(join(baseDir, c))).sort();
  const stalePaths = [...claimedPaths(docText)]
    .filter((p) => !existsSync(join(baseDir, p)))
    .sort();
  const undocumented = disk.filter((d) => !claims.has(d)).sort();
  return { staleClaims, stalePaths, undocumented };
}

function selfTest() {
  const fix = mkdtempSync(join(tmpdir(), "archdrift-"));
  try {
    mkdirSync(join(fix, "packages", "real-pkg"), { recursive: true });
    mkdirSync(join(fix, "packages", "undocumented-pkg"), { recursive: true });
    const doc = "see `packages/real-pkg` and `packages/ghost-pkg` here";
    const r = evaluate(fix, doc);
    if (r.staleClaims.join() !== "packages/ghost-pkg") {
      throw new Error(`stale-claim detection wrong: ${r.staleClaims}`);
    }
    if (r.undocumented.join() !== "packages/undocumented-pkg") {
      throw new Error(`undocumented detection wrong: ${r.undocumented}`);
    }
    mkdirSync(join(fix, "packages", "real-pkg", "src"), { recursive: true });
    const stalePath = evaluate(fix, "see `packages/real-pkg/src` and `packages/real-pkg/src/ghost.ts`");
    if (stalePath.stalePaths.join() !== "packages/real-pkg/src/ghost.ts") {
      throw new Error(`stale path-claim detection wrong: ${stalePath.stalePaths}`);
    }
    const clean = evaluate(fix, "see `packages/real-pkg` and `packages/undocumented-pkg` and `packages/real-pkg/src`");
    if (clean.staleClaims.length || clean.stalePaths.length || clean.undocumented.length) {
      throw new Error("clean fixture produced findings — gate would cry wolf");
    }
  } finally {
    rmSync(fix, { recursive: true, force: true });
  }
}

selfTest();

const UPDATE = process.argv.includes("--update");
const docText = readFileSync(DOC, "utf-8");
const { staleClaims, stalePaths, undocumented } = evaluate(root, docText);

let failed = false;
if (staleClaims.length > 0) {
  console.error(`arch-drift: ${staleClaims.length} AGENTS.md claim(s) point at directories that do not exist:`);
  for (const c of staleClaims) console.error(`  ${c}`);
  console.error("Update or remove the stale claims — agents navigate by this document.");
  failed = true;
}
if (stalePaths.length > 0) {
  console.error(`arch-drift: ${stalePaths.length} AGENTS.md path claim(s) do not exist:`);
  for (const p of stalePaths) console.error(`  ${p}`);
  failed = true;
}

let baseline = { undocumented: [] };
if (existsSync(BASELINE)) baseline = JSON.parse(readFileSync(BASELINE, "utf-8"));
const known = new Set(baseline.undocumented);
const current = new Set(undocumented);
const fresh = [...current].filter((d) => !known.has(d));
const cleared = [...known].filter((d) => !current.has(d));

if (UPDATE) {
  writeFileSync(BASELINE, JSON.stringify({
    undocumented: [...current].sort(),
    updatedAt: new Date().toISOString(),
  }, null, 2) + "\n");
  console.log(`arch-drift baseline updated: ${current.size} undocumented dir(s)`);
  process.exit(failed ? 1 : 0);
}

if (fresh.length > 0) {
  console.error(`arch-drift: ${fresh.length} NEW package/app dir(s) undocumented in AGENTS.md:`);
  for (const d of fresh) console.error(`  ${d}`);
  console.error("Add a row to the architecture table or make a conscious act: node scripts/check-arch-drift.mjs --update");
  failed = true;
}

if (!failed) {
  console.log(
    `arch-drift gate: clean (${[...known].length} baselined undocumented` +
    (cleared.length ? `, ${cleared.length} documented since baseline — rerun --update to bank progress` : "") +
    ")",
  );
}
process.exit(failed ? 1 : 0);

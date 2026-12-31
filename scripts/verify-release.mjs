#!/usr/bin/env node
// Verifies a downloaded CodePilot release: SHA256SUMS checksums plus
// build-provenance attestations, so a user does not have to reconstruct the
// two verification commands by hand. Exit code is honest: non-zero when any
// asset fails either layer. Attestation verification needs the gh CLI and
// network access; checksum verification is offline.
//
// Usage:
//   node scripts/verify-release.mjs <dir-with-release-assets>
//   node scripts/verify-release.mjs --tag vX.Y.Z [--dir <download-dir>]
//       (downloads the release assets with `gh release download` first)
//   --checksums-only verifies checksums without provenance attestations

import { createHash } from "node:crypto";
import { readFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { join, resolve, basename } from "node:path";
import { execFileSync } from "node:child_process";

const REPO = "dtssv/CodePilot";

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function fail(msg) {
  console.error(`verify-release: ${msg}`);
  process.exit(2);
}

const args = process.argv.slice(2);
let dir = null;
let tag = null;
let checksumsOnly = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--tag") tag = args[++i];
  else if (args[i] === "--dir") dir = args[++i];
  else if (args[i] === "--checksums-only") checksumsOnly = true;
  else if (!args[i].startsWith("-")) dir = args[i];
}

if (tag) {
  dir = resolve(dir ?? `release-${tag}`);
  mkdirSync(dir, { recursive: true });
  console.log(`Downloading release ${tag} assets into ${dir} …`);
  try {
    execFileSync("gh", ["release", "download", tag, "--repo", REPO, "--dir", dir, "--clobber"], { stdio: "inherit" });
  } catch {
    fail(`gh release download failed — is the gh CLI installed and authenticated?`);
  }
}
if (!dir) fail("usage: node scripts/verify-release.mjs <dir> | --tag <tag> [--dir <dir>]");
dir = resolve(dir);

const sumsPath = join(dir, "SHA256SUMS.txt");
if (!existsSync(sumsPath)) fail(`SHA256SUMS.txt not found in ${dir} — is this a release download?`);

// Layer 1: checksums. SHA256SUMS.txt lines are `<hash>  <filename>` (shasum format).
const lines = readFileSync(sumsPath, "utf8").split("\n").map((l) => l.trimEnd()).filter(Boolean);
const entries = [];
for (const line of lines) {
  const m = line.match(/^([0-9a-f]{64})\s+(.+)$/);
  if (!m) fail(`malformed SHA256SUMS.txt line: ${line}`);
  entries.push({ hash: m[1], file: m[2].replace(/^\*/, "") }); // strip binary-mode marker if present
}

let checksumFailures = 0;
const missing = [];
for (const { hash, file } of entries) {
  const path = join(dir, file);
  if (!existsSync(path)) {
    missing.push(file);
    checksumFailures++;
    console.log(`MISSING  ${file}`);
    continue;
  }
  const actual = sha256(path);
  if (actual === hash) {
    console.log(`OK       ${file}`);
  } else {
    checksumFailures++;
    console.log(`CORRUPT  ${file}\n         expected ${hash}\n         actual   ${actual}`);
  }
}

// Layer 2: provenance attestations for every checksummed artifact present.
// install scripts and SHA256SUMS itself are not attested subjects (they are
// not build artifacts), so they are skipped here by design.
let attested = 0;
let attestSkipped = 0;
let attestFailures = 0;
const SKIP_ATTEST = new Set(["install.sh", "install.ps1", "install.cmd", "SHA256SUMS.txt"]);
let ghAvailable = true;
try {
  execFileSync("gh", ["--version"], { stdio: "pipe" });
} catch {
  ghAvailable = false;
}

if (!checksumsOnly && !ghAvailable) {
  console.log("ATTEST-UNAVAILABLE gh CLI not found; provenance verification cannot run.");
  console.log("Install gh (https://cli.github.com/) or pass --checksums-only to explicitly skip attestations.");
  process.exit(1);
}

for (const { file } of entries) {
  const path = join(dir, file);
  if (!existsSync(path) || SKIP_ATTEST.has(basename(file)) || checksumsOnly) {
    attestSkipped++;
    continue;
  }
  try {
    execFileSync("gh", ["attestation", "verify", path, "--repo", REPO], { stdio: "pipe" });
    console.log(`ATTESTED ${file}`);
    attested++;
  } catch {
    attestFailures++;
    console.log(`ATTEST-FAILED  ${file}`);
  }
}

console.log(
  `\n${entries.length - checksumFailures}/${entries.length} checksums OK` +
    (missing.length ? ` (${missing.length} missing)` : "") +
    `; attestations: ${attested} verified, ${attestFailures} failed, ${attestSkipped} skipped`,
);
if (checksumFailures > 0 || attestFailures > 0) process.exit(1);
if (checksumsOnly) {
  console.log("WARNING: --checksums-only skipped provenance attestations; checksums alone do not prove provenance");
}
console.log("release verification PASSED");

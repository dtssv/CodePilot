#!/usr/bin/env node
// Sign the remote-catalog manifest: hashes every catalog file, stamps
// updatedAt, signs the canonical body with the maintainer ed25519 key, and
// writes catalog/manifest.json (+ the bundled mirror). The private key lives
// OUTSIDE the repository at ~/.codepilot/catalog-signing/key.pkcs8.b64 —
// committing it would void the entire trust chain. Run after editing any
// catalog/*.json; an unsigned or stale manifest makes every client refuse
// remote catalog updates (fail-closed by design).
import { createHash, sign as cryptoSign } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const KEY_ID = "codepilot-catalog-2026-1";
const KEY_PATH = join(homedir(), ".codepilot", "catalog-signing", "key.pkcs8.b64");
const CATALOG_DIR = join(process.cwd(), "catalog");
const MIRROR_DIR = join(process.cwd(), "packages", "core", "catalog");
// Sign exactly the files the origin serves — a catalog absent from the
// manifest can never update remotely (fail-closed), which is the correct
// posture for a file the origin does not publish anyway.
const CATALOG_FILES = [
  "connectors.json",
  "provider-templates.json",
  "search-engines.json",
  "mcp-markets.json",
  "model-reasoning.json",
  "model-costs.json",
];

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function sha256Hex(text) {
  // Hash the LF-normalized text so a CRLF checkout signs the same bytes CI serves.
  return createHash("sha256").update(text.replace(/\r\n/g, "\n"), "utf-8").digest("hex");
}

if (!existsSync(KEY_PATH)) {
  console.error(`signing key not found at ${KEY_PATH}`);
  console.error("mint one with: node -e \"require('node:crypto').generateKeyPairSync('ed25519',...)\" — see catalogSign.ts header");
  process.exit(1);
}
const privateKeyBase64 = readFileSync(KEY_PATH, "utf-8").trim();

const catalogs = {};
for (const file of CATALOG_FILES) {
  const path = join(CATALOG_DIR, file);
  if (!existsSync(path)) {
    console.error(`missing catalog file: ${path}`);
    process.exit(1);
  }
  const bytes = readFileSync(path, "utf-8");
  const name = file.replace(/\.json$/, "");
  catalogs[name] = { file, sha256: sha256Hex(bytes) };
}

const updatedAt = new Date().toISOString().slice(0, 10);
const body = { version: 2, updatedAt, catalogs };
const { signature: _omit, ...unsigned } = body;
const payload = canonicalJson(unsigned);
const signature = cryptoSign(
  null,
  Buffer.from(payload, "utf-8"),
  { key: Buffer.from(privateKeyBase64, "base64"), format: "der", type: "pkcs8" },
);
const manifest = {
  ...body,
  signature: { keyId: KEY_ID, algorithm: "ed25519", value: signature.toString("base64") },
};
const text = JSON.stringify(manifest, null, 2) + "\n";
writeFileSync(join(CATALOG_DIR, "manifest.json"), text);
if (existsSync(MIRROR_DIR)) writeFileSync(join(MIRROR_DIR, "manifest.json"), text);
console.log(`signed manifest: updatedAt=${updatedAt} keyId=${KEY_ID}`);
console.log(`catalogs: ${Object.keys(catalogs).join(", ")}`);

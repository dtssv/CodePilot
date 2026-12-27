/**
 * Catalog update signing: the remote catalog controls per-model reasoning
 * tiers, prices, provider templates and connector metadata — every one of
 * them silently shapes model behavior, so an unsigned update channel would
 * let anyone able to serve the origin bytes rewrite agent behavior without
 * ever touching the binary. HTTPS authenticates the host, not the content's
 * provenance through mirrors, caches, or a compromised origin account.
 *
 * Design: the manifest is the trust root. It carries per-file sha256 hashes
 * and an ed25519 signature over its own canonical body; the verifying key is
 * embedded here (it ships with the software, like any update-signing key).
 * Freshness is enforced monotonically on the signed `updatedAt` — a replayed
 * older-but-validly-signed manifest is a rollback attack, not an update.
 * Everything fail-closed: any verification gap rejects the update and the
 * caller keeps serving the previous cache or the bundled seed, so the worst
 * case of a broken signing chain is "catalogs stop refreshing", never
 * "tampered behavior ships".
 *
 * Key custody: the private half is NOT in this repository. Maintainers sign
 * with `scripts/catalog-sign.mjs`; rotation appends a key id here and the
 * new key signs thereafter (old ids stay valid for overlap windows).
 */

import { createHash, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { canonicalJson as canonicalJsonShared } from "@codepilot/contracts/canonicalJson.js";

export interface CatalogSigningKey {
  keyId: string;
  /** base64-encoded DER (spki) ed25519 public key. */
  publicKeyBase64: string;
}

/** Test override for the verification keyring: the fetch path resolves keys
 * through {@link verificationKeys}, so integration tests can pin their own
 * ephemeral keypair without mutating the embedded constant. Production code
 * never calls the setter. */
let keyOverride: readonly CatalogSigningKey[] | null = null;

export function verificationKeys(): readonly CatalogSigningKey[] {
  return keyOverride ?? CATALOG_SIGNING_KEYS;
}

export function setCatalogVerificationKeysForTests(keys: readonly CatalogSigningKey[] | null): void {
  keyOverride = keys;
}

/** Embedded verification keys, newest first. Rotation appends; removing a
 * retired id is a deliberate act after the overlap window closes. */
export const CATALOG_SIGNING_KEYS: readonly CatalogSigningKey[] = [
  {
    keyId: "codepilot-catalog-2026-1",
    publicKeyBase64: "MCowBQYDK2VwAyEAbSMx7fAPUQ2tzKzjq0Rx71TEUHoWoKM0iKqKpWcRWfw=",
  },
];

export interface SignedManifest {
  version: number;
  updatedAt: string;
  catalogs: Record<string, { file: string; sha256: string }>;
  signature?:
    | {
        keyId: string;
        algorithm: string;
        value: string;
      }
    | undefined;
}

/** Deterministic serialization used as catalog-signature input. */
export function canonicalJson(value: unknown): string {
  return canonicalJsonShared(value);
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

/** The bytes the signature covers: the manifest body minus the signature
 * field itself, canonically serialized. */
export function manifestSigningPayload(manifest: SignedManifest): string {
  const { signature: _omit, ...body } = manifest;
  return canonicalJson(body);
}

export type ManifestVerification = { ok: true; manifest: SignedManifest } | { ok: false; reason: string };

/** Verify a signed manifest document. Pure check — no freshness comparison
 * here; the caller compares `updatedAt` against what it already holds because
 * only it knows the baseline. */
export function verifyManifest(manifestText: string, keys: readonly CatalogSigningKey[] = verificationKeys()): ManifestVerification {
  let parsed: SignedManifest;
  try {
    parsed = JSON.parse(manifestText) as SignedManifest;
  } catch {
    return { ok: false, reason: "manifest is not valid JSON" };
  }
  const sig = parsed.signature;
  if (!sig || typeof sig.value !== "string" || typeof sig.keyId !== "string") {
    return { ok: false, reason: "manifest carries no signature" };
  }
  if (sig.algorithm !== "ed25519") {
    return {
      ok: false,
      reason: `unsupported signature algorithm: ${sig.algorithm}`,
    };
  }
  const key = keys.find((k) => k.keyId === sig.keyId);
  if (!key || key.publicKeyBase64.length === 0) {
    return {
      ok: false,
      reason: `no embedded verification key for id "${sig.keyId}"`,
    };
  }
  if (!/^\d{4}-\d{2}-\d{2}/.test(parsed.updatedAt ?? "")) {
    return { ok: false, reason: "manifest updatedAt missing or malformed" };
  }
  if (typeof parsed.catalogs !== "object" || parsed.catalogs === null) {
    return { ok: false, reason: "manifest carries no catalog hash table" };
  }
  let valid = false;
  try {
    valid = cryptoVerify(
      null,
      Buffer.from(manifestSigningPayload(parsed), "utf-8"),
      {
        key: Buffer.from(key.publicKeyBase64, "base64"),
        format: "der",
        type: "spki",
      },
      Buffer.from(sig.value, "base64"),
    );
  } catch {
    return {
      ok: false,
      reason: "signature verification errored (malformed key or signature)",
    };
  }
  if (!valid) return { ok: false, reason: "signature does not match manifest body" };
  return { ok: true, manifest: parsed };
}

/** Verify one fetched catalog file against its manifest entry: the sha256 of
 * the exact bytes served must match the signed hash. */
export function verifyCatalogBytes(name: string, fileBytes: string, manifest: SignedManifest): { ok: true } | { ok: false; reason: string } {
  const entry = manifest.catalogs[name];
  if (!entry) return { ok: false, reason: `manifest has no entry for "${name}"` };
  const actual = sha256Hex(fileBytes);
  if (actual !== entry.sha256) {
    return {
      ok: false,
      reason: `hash mismatch for "${name}" (manifest ${entry.sha256.slice(0, 12)}…, served ${actual.slice(0, 12)}…)`,
    };
  }
  return { ok: true };
}

/** Signing side — used by the maintainer tooling and tests. Ships in the
 * package because it is key-material-agnostic: nothing here is sensitive,
 * only the private key a caller supplies is. */
export function signManifest(body: Omit<SignedManifest, "signature">, keyId: string, privateKeyBase64: string): SignedManifest {
  const unsigned: SignedManifest = { ...body };
  const payload = manifestSigningPayload(unsigned);
  const signature = cryptoSign(null, Buffer.from(payload, "utf-8"), {
    key: Buffer.from(privateKeyBase64, "base64"),
    format: "der",
    type: "pkcs8",
  });
  return {
    ...unsigned,
    signature: {
      keyId,
      algorithm: "ed25519",
      value: signature.toString("base64"),
    },
  };
}

/** Build the manifest body for a set of catalog files: hashes over exact
 * file bytes. Tooling helper shared by the signing script and tests. */
export function buildManifestBody(updatedAt: string, files: Record<string, { file: string; bytes: string }>): Omit<SignedManifest, "signature"> {
  const catalogs: Record<string, { file: string; sha256: string }> = {};
  for (const [name, entry] of Object.entries(files)) {
    catalogs[name] = { file: entry.file, sha256: sha256Hex(entry.bytes) };
  }
  return { version: 2, updatedAt, catalogs };
}

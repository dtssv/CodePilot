// Catalog signing end-to-end: the remote-catalog update channel must accept
// validly signed content and refuse every tamper shape — bad signature, wrong
// key, hash mismatch, rollback replay, unsigned transitional state — falling
// back to the bundled seed so a broken signing chain means "catalogs stop
// refreshing", never "tampered model behavior ships".

import { generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  buildManifestBody,
  canonicalJson,
  setCatalogVerificationKeysForTests,
  signManifest,
  verifyCatalogBytes,
  verifyManifest,
  type CatalogSigningKey,
} from "@codepilot/providers/catalogSign.js";
import { loadCatalogDocument, resetCatalogMemoryForTests } from "@codepilot/providers/remoteCatalog.js";

function mintKeypair(): { publicKeyBase64: string; privateKeyBase64: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyBase64: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
    privateKeyBase64: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  };
}

const keypair = mintKeypair();
const testKeys: CatalogSigningKey[] = [{ keyId: "test-key-1", publicKeyBase64: keypair.publicKeyBase64 }];

describe("verifyManifest pure checks", () => {
  const catalogBytes = JSON.stringify({ version: 1, entries: [] });
  const body = buildManifestBody("2026-12-20", {
    "model-reasoning": { file: "model-reasoning.json", bytes: catalogBytes },
  });

  it("roundtrip: a validly signed manifest verifies", () => {
    const signed = signManifest(body, "test-key-1", keypair.privateKeyBase64);
    const result = verifyManifest(JSON.stringify(signed), testKeys);
    expect(result.ok).toBe(true);
  });

  it("refuses a tampered body even though the signature itself is well-formed", () => {
    const signed = signManifest(body, "test-key-1", keypair.privateKeyBase64);
    signed.catalogs["model-reasoning"]!.sha256 = "0".repeat(64);
    const result = verifyManifest(JSON.stringify(signed), testKeys);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("does not match");
  });

  it("refuses an unknown key id — key substitution is not verification", () => {
    const other = mintKeypair();
    const signed = signManifest(body, "test-key-1", other.privateKeyBase64);
    // Re-signing with a different key under the same id must fail because the
    // embedded key for that id is the original one.
    const result = verifyManifest(JSON.stringify(signed), testKeys);
    expect(result.ok).toBe(false);
  });

  it("refuses an unsigned manifest — the transitional unsigned state included", () => {
    const result = verifyManifest(JSON.stringify(body), testKeys);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("no signature");
  });

  it("refuses malformed JSON and malformed updatedAt", () => {
    expect(verifyManifest("not json", testKeys).ok).toBe(false);
    const signed = signManifest({ ...body, updatedAt: "garbage" }, "test-key-1", keypair.privateKeyBase64);
    expect(verifyManifest(JSON.stringify(signed), testKeys).ok).toBe(false);
  });

  it("canonical serialization is key-order independent", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  });
});

describe("verifyCatalogBytes", () => {
  it("accepts exact bytes and refuses one-byte differences", () => {
    const bytes = JSON.stringify({ data: [1, 2, 3] });
    const body = buildManifestBody("2026-12-20", {
      "model-costs": { file: "model-costs.json", bytes },
    });
    const signed = signManifest(body, "test-key-1", keypair.privateKeyBase64);
    expect(verifyCatalogBytes("model-costs", bytes, signed).ok).toBe(true);
    expect(verifyCatalogBytes("model-costs", `${bytes} `, signed).ok).toBe(false);
    expect(verifyCatalogBytes("connectors", bytes, signed).ok).toBe(false);
  });
});

describe("loadCatalogDocument through the signed channel", () => {
  let server: Server | null = null;
  let cacheDir = "";
  const dirs: string[] = [];
  let servedFiles: Record<string, string> = {};

  beforeEach(async () => {
    resetCatalogMemoryForTests();
    setCatalogVerificationKeysForTests(testKeys);
    cacheDir = mkdtempSync(join(tmpdir(), "cp-cat-cache-"));
    dirs.push(cacheDir);
    process.env.CODEPILOT_CATALOG_CACHE_DIR = cacheDir;
    servedFiles = {};
    server = createServer((req, res) => {
      const name = (req.url ?? "").replace(/^\//, "");
      const body = servedFiles[name];
      if (body === undefined) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(body);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    process.env.CODEPILOT_CATALOG_BASE_URL = `http://127.0.0.1:${port}`;
  });

  afterEach(async () => {
    delete process.env.CODEPILOT_CATALOG_BASE_URL;
    delete process.env.CODEPILOT_CATALOG_CACHE_DIR;
    if (server) await new Promise((resolve) => server!.close(resolve));
    server = null;
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    resetCatalogMemoryForTests();
    setCatalogVerificationKeysForTests(null);
  });

  function serveSignedCatalog(opts?: { updatedAt?: string; tamperCatalog?: boolean; tamperKey?: boolean }): void {
    const catalogBytes = JSON.stringify({
      version: 1,
      wires: {},
      models: [{ id: "m" }],
    });
    const body = buildManifestBody(opts?.updatedAt ?? "2026-12-20", {
      "model-reasoning": { file: "model-reasoning.json", bytes: catalogBytes },
    });
    const key = opts?.tamperKey ? mintKeypair() : keypair;
    const signed = signManifest(body, "test-key-1", key.privateKeyBase64);
    servedFiles["manifest.json"] = JSON.stringify(signed);
    servedFiles["model-reasoning.json"] = opts?.tamperCatalog ? `${catalogBytes} ` : catalogBytes;
  }

  it("positive path: a validly signed update is accepted and served as remote", async () => {
    serveSignedCatalog();
    const result = await loadCatalogDocument<{ models?: unknown[] }>("model-reasoning", { force: true });
    expect(result.source).toBe("remote");
    expect(Array.isArray(result.data.models)).toBe(true);
  });

  it("a catalog whose bytes drift one byte from the signed hash is refused", async () => {
    serveSignedCatalog({ tamperCatalog: true });
    const result = await loadCatalogDocument<unknown>("model-reasoning", {
      force: true,
    });
    expect(result.source).not.toBe("remote");
  });

  it("a manifest signed by a substituted key is refused", async () => {
    serveSignedCatalog({ tamperKey: true });
    const result = await loadCatalogDocument<unknown>("model-reasoning", {
      force: true,
    });
    expect(result.source).not.toBe("remote");
  });

  it("unsigned transitional state: manifest without signature is refused, seed survives", async () => {
    const catalogBytes = JSON.stringify({ version: 1, wires: {}, models: [] });
    const body = buildManifestBody("2026-12-20", {
      "model-reasoning": { file: "model-reasoning.json", bytes: catalogBytes },
    });
    servedFiles["manifest.json"] = JSON.stringify(body); // no signature field
    servedFiles["model-reasoning.json"] = catalogBytes;
    const result = await loadCatalogDocument<unknown>("model-reasoning", {
      force: true,
    });
    expect(result.source).not.toBe("remote");
    expect(result.data).toBeTruthy();
  });

  it("rollback: a validly signed but older manifest never replaces newer verified content", async () => {
    // First update at the newer date lands in cache...
    serveSignedCatalog({ updatedAt: "2026-12-20" });
    const first = await loadCatalogDocument<unknown>("model-reasoning", {
      force: true,
    });
    expect(first.source).toBe("remote");
    // ...then the origin replays a validly signed older manifest: refused.
    serveSignedCatalog({ updatedAt: "2026-11-01" });
    resetCatalogMemoryForTests();
    const second = await loadCatalogDocument<unknown>("model-reasoning", {
      force: true,
    });
    // Cache still serves (source reads back as cache/memory, not a fresh remote fetch).
    expect(second.source).not.toBe("remote");
    expect(second.data).toBeTruthy();
    resetCatalogMemoryForTests();
    const third = await loadCatalogDocument<unknown>("model-reasoning", {
      force: true,
    });
    expect(third.source).not.toBe("remote");
    expect(third.data).toBeTruthy();
  });
});

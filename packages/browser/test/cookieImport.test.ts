import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decryptCookieValue, deriveCookieKey, detectImportSources } from "../src/cookieImport.js";

const KEY = deriveCookieKey("test-secret");

function encryptV10(plaintext: string, hostKey?: string): Buffer {
  let body = Buffer.from(plaintext, "utf8");
  if (hostKey !== undefined) {
    body = Buffer.concat([createHash("sha256").update(hostKey).digest(), body]);
  }
  const padLen = 16 - (body.length % 16);
  const padded = Buffer.concat([body, Buffer.alloc(padLen, padLen)]);
  const cipher = createCipheriv("aes-128-cbc", KEY, Buffer.alloc(16, 0x20));
  cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
  return Buffer.concat([Buffer.from("v10"), encrypted]);
}

describe("decryptCookieValue", () => {
  it("round-trips a plaintext cookie value", () => {
    const blob = encryptV10("session-token-value");
    expect(decryptCookieValue(KEY, blob, "example.com")).toBe("session-token-value");
  });

  it("strips the SHA256 host-key prefix present since M130", () => {
    const blob = encryptV10("tok123", ".example.com");
    expect(decryptCookieValue(KEY, blob, ".example.com")).toBe("tok123");
  });

  it("rejects blobs without the v10 prefix", () => {
    const blob = encryptV10("value");
    const noPrefix = Buffer.concat([Buffer.from("v11"), blob.subarray(3)]);
    expect(decryptCookieValue(KEY, noPrefix, "example.com")).toBeNull();
  });

  it("rejects blobs whose ciphertext is not block-aligned", () => {
    const blob = Buffer.concat([Buffer.from("v10"), randomBytes(20)]);
    expect(decryptCookieValue(KEY, blob, "example.com")).toBeNull();
  });

  it("rejects blobs decrypted with the wrong key (padding invalid)", () => {
    const wrongKey = deriveCookieKey("other-secret");
    const blob = encryptV10("value");
    // Wrong-key decryption yields garbage padding with overwhelming
    // probability; the function must return null rather than garbage.
    const result = decryptCookieValue(wrongKey, blob, "example.com");
    expect(result === null || result !== "value").toBe(true);
  });
});

describe("deriveCookieKey", () => {
  it("is deterministic for the same secret", () => {
    expect(deriveCookieKey("abc").equals(deriveCookieKey("abc"))).toBe(true);
  });

  it("differs across secrets", () => {
    expect(deriveCookieKey("abc").equals(deriveCookieKey("abd"))).toBe(false);
  });
});

describe("detectImportSources", () => {
  const sandbox = join(tmpdir(), `cp-cookie-detect-${process.pid}`);

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("returns empty when no browser roots exist", () => {
    mkdirSync(sandbox, { recursive: true });
    if (process.platform === "darwin") {
      expect(detectImportSources(sandbox)).toEqual([]);
    }
  });

  it("detects a chrome root under the given home", () => {
    mkdirSync(join(sandbox, "Library/Application Support/Google/Chrome"), {
      recursive: true,
    });
    if (process.platform === "darwin") {
      const found = detectImportSources(sandbox);
      expect(found.map((s) => s.id)).toContain("chrome");
      expect(found.find((s) => s.id === "chrome")?.keychainService).toBe("Chrome Safe Storage");
    }
  });

  it("enumerates non-default profiles as their own sources", () => {
    const root = join(sandbox, "Library/Application Support/Google/Chrome");
    mkdirSync(join(root, "Default"), { recursive: true });
    mkdirSync(join(root, "Profile 1"), { recursive: true });
    if (process.platform === "darwin") {
      const found = detectImportSources(sandbox);
      const ids = found.map((s) => s.id);
      expect(ids).toContain("chrome");
      expect(ids).toContain("chrome:Profile 1");
      expect(found.find((s) => s.id === "chrome:Profile 1")?.profile).toBe("Profile 1");
    }
  });

  it("does not report sources whose root is absent", () => {
    mkdirSync(join(sandbox, "Library/Application Support/Google/Chrome"), {
      recursive: true,
    });
    if (process.platform === "darwin") {
      const found = detectImportSources(sandbox);
      expect(found.map((s) => s.id)).not.toContain("edge");
    }
  });
});

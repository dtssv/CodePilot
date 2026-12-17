// Direct pins for the shared hash-trust mechanism: the security invariants
// (first appearance is not consent, drift re-closes, corrupt state never
// fail-opens, key-order-independent hashing) belong to the mechanism itself,
// not to any one consumer's integration test.

import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HashTrustStore, stableStringify } from "@codepilot/trust/hashTrustStore.js";

describe("stableStringify", () => {
  it("is key-order-independent for objects", () => {
    expect(stableStringify({ a: 1, b: 2 })).toBe(stableStringify({ b: 2, a: 1 }));
  });

  it("sorts keys recursively through nested objects", () => {
    const x = { outer: { z: 1, a: 2 }, list: [{ y: 1, b: 2 }] };
    const y = { list: [{ b: 2, y: 1 }], outer: { a: 2, z: 1 } };
    expect(stableStringify(x)).toBe(stableStringify(y));
  });

  it("keeps array order significant", () => {
    expect(stableStringify([1, 2])).not.toBe(stableStringify([2, 1]));
  });

  it("handles primitives and null", () => {
    expect(stableStringify(null)).toBe("null");
    expect(stableStringify("s")).toBe('"s"');
    expect(stableStringify(3)).toBe("3");
  });
});

describe("HashTrustStore", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = "";
  });

  function store(fileKey = "servers"): { s: HashTrustStore; file: string } {
    dir = dir || mkdtempSync(join(tmpdir(), "hts-"));
    const file = join(dir, "trust.json");
    return { s: new HashTrustStore(file, fileKey), file };
  }

  it("no record means untrusted — first appearance is not consent", async () => {
    const { s } = store();
    await s.load();
    expect(s.isTrusted("srv", "anyhash")).toBe(false);
    expect(s.recorded("srv")).toBeNull();
  });

  it("a recorded hash trusts exactly that hash and nothing else", async () => {
    const { s } = store();
    await s.record("srv", "hash-v1");
    expect(s.isTrusted("srv", "hash-v1")).toBe(true);
    // Content drift re-closes trust even though a record exists.
    expect(s.isTrusted("srv", "hash-v2")).toBe(false);
  });

  it("persists across instances (round-trip through the file)", async () => {
    const { s, file } = store();
    await s.record("srv", "hash-v1");
    const reread = new HashTrustStore(file, "servers");
    await reread.load();
    expect(reread.isTrusted("srv", "hash-v1")).toBe(true);
  });

  it("forget drops the record and persists the drop", async () => {
    const { s, file } = store();
    await s.record("srv", "hash-v1");
    await s.forget("srv");
    expect(s.isTrusted("srv", "hash-v1")).toBe(false);
    const reread = new HashTrustStore(file, "servers");
    await reread.load();
    expect(reread.recorded("srv")).toBeNull();
  });

  it("a corrupt file loads empty — never fail-open", async () => {
    const { s, file } = store();
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, "{ not json", "utf-8");
    await s.load();
    expect(s.isTrusted("srv", "hash-v1")).toBe(false);
  });

  it("load filters empty and non-string hashes", async () => {
    const { s, file } = store();
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ servers: { good: "h1", empty: "", bad: 42 } }), "utf-8");
    await s.load();
    expect(s.recorded("good")).toBe("h1");
    expect(s.recorded("empty")).toBeNull();
    expect(s.recorded("bad")).toBeNull();
  });

  it("persist creates missing parent directories", async () => {
    dir = mkdtempSync(join(tmpdir(), "hts-"));
    const file = join(dir, "deep", "nested", "trust.json");
    const s = new HashTrustStore(file, "servers");
    await s.record("srv", "h");
    expect(JSON.parse(readFileSync(file, "utf-8")).servers.srv).toBe("h");
  });

  it("the file key is part of the on-disk contract", async () => {
    const { s, file } = store("plugins");
    await s.record("plug", "h");
    const raw = JSON.parse(readFileSync(file, "utf-8"));
    expect(raw.plugins).toBeDefined();
    expect(raw.servers).toBeUndefined();
    void statSync(file);
  });
});

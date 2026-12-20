import { describe, expect, test } from "vitest";
import { crc32, zipStore } from "../src/traceArchive.js";
import { parseZip } from "./zipTestUtil.js";

describe("zipStore encoder", () => {
  test("crc32 matches the published IEEE check vector", () => {
    // The canonical check value of the CRC-32 specification.
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array(0))).toBe(0);
  });

  test("single entry round-trips byte-exact through independent parsing", () => {
    const payload = new TextEncoder().encode("forensic-payload-äöü-binary-\x00\x01");
    const zip = zipStore([{ name: "a/b/c.json", bytes: payload }]);
    expect(zip[0]).toBe(0x50);
    expect(zip[1]).toBe(0x4b);
    const entries = parseZip(zip);
    expect(entries).toHaveLength(1);
    expect(entries[0].name).toBe("a/b/c.json");
    expect(Buffer.from(entries[0].bytes).equals(Buffer.from(payload))).toBe(true);
  });

  test("multi-entry archives preserve order, names, and binary content", () => {
    const pngish = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 255, 254]);
    const text = new TextEncoder().encode("x".repeat(5000));
    const zip = zipStore([
      { name: "manifest.json", bytes: new TextEncoder().encode("{}") },
      { name: "states/0000.screenshot.png", bytes: pngish },
      { name: "states/0000.snapshot.json", bytes: text },
    ]);
    const entries = parseZip(zip);
    expect(entries.map((e) => e.name)).toEqual(["manifest.json", "states/0000.screenshot.png", "states/0000.snapshot.json"]);
    expect(Buffer.from(entries[1].bytes).equals(Buffer.from(pngish))).toBe(true);
    expect(Buffer.from(entries[2].bytes).equals(Buffer.from(text))).toBe(true);
  });

  test("repetitive payloads actually deflate", () => {
    const text = new TextEncoder().encode("ab".repeat(2000));
    const zip = zipStore([{ name: "big.txt", bytes: text }]);
    // 4000 compressible bytes must end up far smaller than stored size.
    expect(zip.length).toBeLessThan(1000);
    const entries = parseZip(zip);
    expect(entries[0].compressed).toBe(true);
    expect(entries[0].bytes.length).toBe(text.length);
  });

  test("empty archive is still a well-formed zip", () => {
    const entries = parseZip(zipStore([]));
    expect(entries).toEqual([]);
  });
});

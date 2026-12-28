// Source-plane ripgrep binary resolution and embedded-extraction mechanics.
// Bookkeeping checks both the dev fallback (@vscode/ripgrep from node_modules)
// and the extraction primitive used by Bun-compiled binaries; no Bun compile
// is required here.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "@codepilot/kernel/types.js";
import { grepTool } from "@codepilot/tools/grep.js";
import { extractEmbeddedRgBinary, RG_BINARY_SHA256, resetRgBinaryCache, resolveRgBinary } from "../src/grepRipgrep.js";
import { describe, expect, it } from "vitest";

const RELEASE_TARGETS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"] as const;

function ctx(cwd: string): ToolContext {
  return {
    cwd,
    artifact: async () => "art",
    readArtifact: async () => "",
  } as ToolContext;
}

describe("ripgrep binary resolution", () => {
  it("pins a SHA-256 for every release target", () => {
    for (const key of RELEASE_TARGETS) {
      expect(RG_BINARY_SHA256[key]).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(Object.keys(RG_BINARY_SHA256).sort()).toEqual([...RELEASE_TARGETS].sort());
  });

  it("resolves a hash-verified binary for this host", async () => {
    resetRgBinaryCache();
    const bin = await resolveRgBinary();
    expect(bin).toBeTruthy();
    const key = `${process.platform}-${process.arch}`;
    const expected = RG_BINARY_SHA256[key];
    expect(expected).toBeTruthy();
    const hash = createHash("sha256").update(readFileSync(bin!)).digest("hex");
    expect(hash).toBe(expected);
  });

  it("searches with PATH cleared of system rg", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-rg-path-"));
    writeFileSync(join(dir, "hit.txt"), "PACKAGED_RG_MARKER\n");
    const prev = process.env.PATH;
    process.env.PATH = dir;
    try {
      resetRgBinaryCache();
      const res = await grepTool.execute({ pattern: "PACKAGED_RG_MARKER" }, ctx(dir));
      expect(res.isError).toBeFalsy();
      expect(res.content).toContain("PACKAGED_RG_MARKER");
    } finally {
      process.env.PATH = prev;
      resetRgBinaryCache();
    }
  });

  it("matches system rg hits when a system binary is on PATH", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-rg-sys-"));
    writeFileSync(join(dir, "a.ts"), "const needle = 1;\n");
    writeFileSync(join(dir, "b.ts"), "const other = 2;\n");
    let systemRg: string | undefined;
    try {
      if (process.platform === "win32") {
        const where = execFileSync("where.exe", ["rg"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
        systemRg = where
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((p) => p.length > 0 && existsSync(p));
      } else {
        systemRg = execFileSync("which", ["rg"], { encoding: "utf-8" }).trim();
      }
    } catch {
      systemRg = undefined;
    }
    const packaged = await grepTool.execute({ pattern: "needle", output_mode: "files_with_matches" }, ctx(dir));
    expect(packaged.content).toMatch(/a\.ts/);
    expect(packaged.content).not.toMatch(/b\.ts/);
    if (!systemRg) {
      expect(packaged.isError).toBeFalsy();
      return;
    }
    const sys = execFileSync(systemRg, ["--files-with-matches", "needle", dir], {
      encoding: "utf-8",
    });
    expect(sys).toMatch(/a\.ts/);
    expect(packaged.content.includes("a.ts")).toBe(sys.includes("a.ts"));
  });
});

describe("embedded ripgrep extraction", () => {
  it("extracts a verified payload with private permissions and verifies the written bytes", () => {
    const root = mkdtempSync(join(tmpdir(), "cp-rg-embed-"));
    try {
      const payload = Buffer.from("#!/bin/sh\necho embedded-rg\n");
      const fixture = join(root, "payload");
      writeFileSync(fixture, payload);
      const sha = createHash("sha256").update(payload).digest("hex");
      const tempRoot = join(root, "tmp");
      const extracted = extractEmbeddedRgBinary({
        embeddedPath: fixture,
        expectedSha256: sha,
        platformKey: "linux-x64",
        tempRoot,
      });
      expect(extracted).toBeTruthy();
      expect(readFileSync(extracted!)).toEqual(payload);
      expect(createHash("sha256").update(readFileSync(extracted!)).digest("hex")).toBe(sha);
      if (process.platform !== "win32") {
        expect(statSync(extracted!).mode & 0o777).toBe(0o500);
        expect(statSync(join(extracted!, "..")).mode & 0o777).toBe(0o700);
      }
    } finally {
      resetRgBinaryCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed and leaves no temp files on SHA mismatch", () => {
    const root = mkdtempSync(join(tmpdir(), "cp-rg-embed-bad-"));
    try {
      const fixture = join(root, "payload");
      writeFileSync(fixture, "tampered binary bytes");
      const tempRoot = join(root, "tmp");
      const extracted = extractEmbeddedRgBinary({
        embeddedPath: fixture,
        expectedSha256: "0".repeat(64),
        platformKey: "linux-x64",
        tempRoot,
      });
      expect(extracted).toBeNull();
      expect(!existsSync(tempRoot) || readdirSync(tempRoot).length === 0).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed when the embedded payload cannot be read", () => {
    const root = mkdtempSync(join(tmpdir(), "cp-rg-embed-missing-"));
    try {
      const extracted = extractEmbeddedRgBinary({
        embeddedPath: join(root, "does-not-exist"),
        expectedSha256: "a".repeat(64),
        platformKey: "linux-x64",
        tempRoot: join(root, "tmp"),
      });
      expect(extracted).toBeNull();
      expect(!existsSync(join(root, "tmp")) || readdirSync(join(root, "tmp")).length === 0).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// Seatbelt profile string escaping. SBPL does not interpret \uXXXX escapes,
// so JSON.stringify silently voids rules for paths with control bytes below
// 0x20 — measured directly before this module existed. sbplString emits raw
// bytes plus structural escapes only. Machine probes run through the real
// sandbox-exec with realpath'd hermetic paths.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { buildSeatbeltProfile, sbplString } from "@codepilot/sandbox/wrap.js";
import { resolveSandbox } from "@codepilot/sandbox/policyResolve.js";

const cleanups: Array<() => void> = [];
afterAll(() => {
  for (const c of cleanups) c();
});

const haveSandboxExec = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

function runProfile(profile: string, argv: string[], dir: string): Promise<number> {
  const pf = join(dir, "probe.sb");
  writeFileSync(pf, profile);
  return new Promise((resolve) => {
    execFile("/usr/bin/sandbox-exec", ["-f", pf, ...argv], { timeout: 15_000 }, (err) => {
      resolve(err ? 1 : 0);
    });
  });
}

describe("sbplString", () => {
  it("passes ordinary paths through unchanged", () => {
    expect(sbplString("/normal/path-1.2/xyz")).toBe('"/normal/path-1.2/xyz"');
  });
  it("emits raw bytes for control characters instead of \\uXXXX", () => {
    expect(sbplString("/a\x01b")).toBe('"/a\x01b"');
    expect(sbplString("/a\x1fb")).toBe('"/a\x1fb"');
  });
  it("escapes the structural set", () => {
    expect(sbplString('/a"b')).toBe('"/a\\"b"');
    expect(sbplString("/a\\b")).toBe('"/a\\\\b"');
    expect(sbplString("/a\nb")).toBe('"/a\\nb"');
    expect(sbplString("/a\tb")).toBe('"/a\\tb"');
  });
});

describe("seatbelt enforcement on control-character paths (real sandbox-exec)", () => {
  it.skipIf(!haveSandboxExec)(
    "writable-root allow and .git carve-out both hold for a control-byte cwd",
    async () => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), "cp-sbesc-")));
      cleanups.push(() => rmSync(base, { recursive: true, force: true }));
      const cwd = join(base, "work\u0001dir");
      mkdirSync(join(cwd, ".git"), { recursive: true });
      writeFileSync(join(cwd, ".git", "config"), "[core]");
      const policy = resolveSandbox({ mode: "workspace-write" }, cwd);
      mkdirSync(policy.privateTmpDir, { recursive: true });
      const profile = buildSeatbeltProfile(policy);

      const allowRc = await runProfile(profile, ["/usr/bin/touch", join(cwd, "ok.txt")], base);
      expect(allowRc, "workspace write allowed").toBe(0);

      const denyRc = await runProfile(profile, ["/bin/sh", "-c", `echo x >> "${join(cwd, ".git", "config")}"`], base);
      expect(denyRc, ".git write denied").toBe(1);
    },
    30_000,
  );
});

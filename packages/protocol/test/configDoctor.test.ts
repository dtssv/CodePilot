import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cmdConfig } from "../src/cli/config.js";

const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalCpHome = process.env.CODEPILOT_HOME;
const originalManaged = process.env.CODEPILOT_MANAGED_CONFIG;
const roots: string[] = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cp-config-doctor-"));
  roots.push(root);
  const home = join(root, "home");
  const cwd = join(root, "repo");
  mkdirSync(join(home, ".codepilot"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CODEPILOT_HOME = home;
  process.env.CODEPILOT_MANAGED_CONFIG = join(root, "managed.json");
  return { root, home, cwd };
}

async function capture(fn: () => Promise<number>) {
  const out: string[] = [];
  const err: string[] = [];
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = ((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await fn();
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
}

afterEach(() => {
  process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  if (originalCpHome === undefined) delete process.env.CODEPILOT_HOME;
  else process.env.CODEPILOT_HOME = originalCpHome;
  if (originalManaged === undefined) delete process.env.CODEPILOT_MANAGED_CONFIG;
  else process.env.CODEPILOT_MANAGED_CONFIG = originalManaged;
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("config doctor", () => {
  it("reports a valid redacted configuration with source precedence", async () => {
    const { home, cwd } = fixture();
    writeFileSync(
      join(home, ".codepilot", "config.json"),
      JSON.stringify({
        provider: "openai",
        model: "gpt-5",
        apiKey: "sk-test-secret",
      }),
    );
    const r = await capture(() => cmdConfig(["doctor"], { cwd }));
    expect(r.code).toBe(0);
    expect(r.out).toContain("✓ config: valid · provider=openai · model=gpt-5");
    expect(r.out).toContain("✓ sources:");
    expect(r.out).toContain("user=");
    expect(r.out).not.toContain("sk-test-secret");
  });

  it("fails closed on strict schema errors", async () => {
    const { home, cwd } = fixture();
    writeFileSync(join(home, ".codepilot", "config.json"), JSON.stringify({ permisions: {} }));
    const r = await capture(() => cmdConfig(["doctor"], { cwd }));
    expect(r.code).toBe(1);
    expect(r.out).toContain("✗ config:");
    expect(r.out).toContain("Unrecognized key(s)");
  });

  it("emits machine-readable rows without credential material", async () => {
    const { home, cwd } = fixture();
    writeFileSync(
      join(home, ".codepilot", "config.json"),
      JSON.stringify({
        provider: "openai",
        model: "gpt-5",
        apiKey: "sk-json-secret",
      }),
    );
    const r = await capture(() => cmdConfig(["doctor"], { cwd, json: true }));
    expect(r.code).toBe(0);
    const report = JSON.parse(r.out);
    expect(report.ok).toBe(true);
    expect(report.rows.map((x: { name: string }) => x.name)).toContain("sources");
    expect(r.out).not.toContain("sk-json-secret");
  });
});

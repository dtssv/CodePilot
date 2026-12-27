// Machine-level probe + inventory pins for the sensitive-read floor. The
// seatbelt profile must deny reads of credential material inside the jail
// even when the readable surface covers the home directory (default allow
// read) — a sandboxed command exfiltrating cloud tokens, browser cookies,
// or pasted-secret shell history is the canonical credential-theft shape.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { SENSITIVE_READ_PATHS, SENSITIVE_READ_TOOL_PATHS } from "@codepilot/sandbox/sensitivePaths.js";
import { buildSeatbeltProfile, wrapCommand } from "@codepilot/sandbox/wrap.js";

const haveSandboxExec = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

/** Execute exactly what production executes: wrapCommand embeds the seatbelt
 * profile and re-invokes sandbox-exec itself — a single real layer. */
function runInSandbox(cwd: string, command: string): Promise<{ stdout: string; code: number | null }> {
  const policy = resolveSandbox({ mode: "workspace-write" }, cwd);
  mkdirSync(policy.privateTmpDir, { recursive: true });
  const wrapped = wrapCommand(command, policy);
  const text = typeof wrapped === "string" ? wrapped : wrapped.command;
  return new Promise((resolve) => {
    execFile("/bin/sh", ["-c", text], { encoding: "utf8", timeout: 15_000 }, (err, stdout) => {
      resolve({
        stdout: String(stdout ?? ""),
        code: err ? ((err as { code?: number }).code ?? 1) : 0,
      });
    });
  });
}

describe("sensitive-read floor inventory", () => {
  it("covers the canonical credential categories", () => {
    const home = homedir();
    const hard = new Set(SENSITIVE_READ_PATHS);
    // Cloud / infra CLI credential stores.
    for (const p of [
      join(home, ".ssh"),
      join(home, ".aws"),
      join(home, ".azure"),
      join(home, ".config", "gcloud"),
      join(home, ".kube"),
      join(home, ".gnupg"),
      join(home, ".terraform.d"),
      join(home, ".vault-token"),
    ])
      expect(hard.has(p), `hard tier missing ${p}`).toBe(true);
    // Plaintext token files (both git-credential locations).
    for (const p of [
      join(home, ".netrc"),
      join(home, ".git-credentials"),
      join(home, ".config", "git", "credentials"),
      join(home, ".pypirc"),
      join(home, ".config", "gh"),
      join(home, ".config", "glab-cli"),
      join(home, ".config", "sops"),
    ])
      expect(hard.has(p), `hard tier missing ${p}`).toBe(true);
    // Browser session material and keychain databases.
    for (const p of [
      join(home, "Library", "Application Support", "Google", "Chrome"),
      join(home, "Library", "Application Support", "Microsoft Edge"),
      join(home, "Library", "Application Support", "BraveSoftware"),
      join(home, "Library", "Application Support", "Firefox"),
      join(home, "Library", "Cookies"),
      join(home, "Library", "Keychains"),
    ])
      expect(hard.has(p), `hard tier missing ${p}`).toBe(true);
    // Shell histories (pasted secrets).
    for (const p of [join(home, ".bash_history"), join(home, ".zsh_history"), join(home, ".config", "fish", "fish_history")])
      expect(hard.has(p), `hard tier missing ${p}`).toBe(true);
    // Build-tool credentials stay in the tool tier — sandboxed builds must
    // still read them for private registries.
    const tool = new Set(SENSITIVE_READ_TOOL_PATHS);
    for (const p of [
      join(home, ".npmrc"),
      join(home, ".m2", "settings.xml"),
      join(home, ".gradle", "gradle.properties"),
      join(home, ".cargo", "credentials.toml"),
      join(home, ".gem", "credentials"),
    ])
      expect(tool.has(p), `tool tier missing ${p}`).toBe(true);
    // Tier disjointness: nothing may sit in both (the tiers contradict).
    for (const p of SENSITIVE_READ_TOOL_PATHS) expect(hard.has(p), `${p} in both tiers`).toBe(false);
  });
});

describe("sensitive-read floor machine probe (real sandbox-exec)", () => {
  it.skipIf(!haveSandboxExec)("denies a sandboxed read of shell history while ordinary home reads succeed", async () => {
    const home = homedir();
    // Hermetic target: the test harness redirects HOME to a private temp dir,
    // so the canary secret is created (and the floor entries resolve) inside
    // it — no dependence on the real user's machine state.
    const canary = `cp-canary-${Date.now()}`;
    writeFileSync(join(home, ".zsh_history"), `secret ${canary}\n`);
    writeFileSync(join(home, "ordinary.txt"), "plain\n");
    // Attack and control in ONE invocation: if the jail failed to apply or
    // denied everything, the control markers go missing and the probe is red
    // rather than vacuously green.
    const probe = await runInSandbox(
      home,
      `cat "$HOME/ordinary.txt" >/dev/null 2>&1 && echo ordinary-read-ok; cat "$HOME/.zsh_history" 2>/dev/null; echo probe-done`,
    );
    expect(probe.stdout).toContain("ordinary-read-ok");
    expect(probe.stdout).toContain("probe-done");
    expect(probe.stdout).not.toContain(canary);
  });

  it.skipIf(!haveSandboxExec)("does not deny build-tool credential files inside the jail (tool tier is tool-only)", async () => {
    const home = homedir();
    // Whether or not the file exists, the profile must not carry a deny for
    // it — the enforcement is scoped to the hard tier.
    const policy = resolveSandbox({ mode: "workspace-write" }, home);
    const profile = buildSeatbeltProfile(policy);
    expect(profile).not.toContain(join(home, ".m2", "settings.xml"));
    expect(profile).not.toContain(join(home, ".gradle", "gradle.properties"));
    expect(profile).toContain(join(home, ".zsh_history"));
  });
});

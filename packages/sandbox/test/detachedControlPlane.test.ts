// Machine-level adversarial probe: when a writable root overlaps ~/.codepilot
// (the canonical case is running the agent in the home directory), the
// detached-subagent control plane must stay host-only — a sandboxed write to
// it is result poisoning / steer injection / permission-envelope tampering.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { buildSeatbeltProfile, wrapCommand } from "@codepilot/sandbox/wrap.js";
import { projectStatePath } from "@codepilot/platform/projectState.js";

const haveSandboxExec = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

function runInSandbox(cwd: string, command: string, profileDir: string): Promise<{ stdout: string; code: number | null }> {
  const policy = resolveSandbox({ mode: "workspace-write" }, cwd);
  mkdirSync(policy.privateTmpDir, { recursive: true });
  const profilePath = join(profileDir, "profile.sb");
  writeFileSync(profilePath, buildSeatbeltProfile(policy));
  const wrapped = wrapCommand(command, policy);
  const text = typeof wrapped === "string" ? wrapped : wrapped.command;
  return new Promise((resolve) => {
    execFile("/usr/bin/sandbox-exec", ["-f", profilePath, "/bin/sh", "-c", text], { encoding: "utf8", timeout: 15_000 }, (err, stdout) => {
      resolve({
        stdout: String(stdout ?? ""),
        code: err ? ((err as { code?: number }).code ?? 1) : 0,
      });
    });
  });
}

describe("detached control plane machine probe (real sandbox-exec)", () => {
  it.skipIf(!haveSandboxExec)(
    "denies sandboxed writes to the detached dir even when the writable root overlaps ~/.codepilot",
    async () => {
      const home = homedir();
      const profileDir = mkdtempSync(join(tmpdir(), "cp-dcp-"));
      const token = `cp-probe-${Date.now()}`;
      // cwd = home: the workspace-write root now covers ~/.codepilot — the exact
      // overlap scenario. The probe must clean up everything it can create.
      const positiveFile = join(home, `${token}-positive`);
      const stateRoot = projectStatePath(home);
      const detachedProbe = join(stateRoot, "detached", token);
      const siblingProbe = join(stateRoot, `${token}-sibling`);
      try {
        mkdirSync(join(stateRoot, "detached"), { recursive: true });

        // Positive control: plain home write succeeds — overlap genuinely in
        // effect, so the attack probe below is meaningful rather than vacuous.
        const positive = await runInSandbox(home, `echo x > "$HOME/${token}-positive" && echo wrote-positive`, profileDir);
        expect(positive.stdout).toContain("wrote-positive");
        expect(existsSync(positiveFile)).toBe(true);

        // Attack probe: write into the detached control plane must be denied.
        const attack = await runInSandbox(
          home,
          `echo x > "$HOME/.codepilot/projects/${stateRoot.split("/").pop()}/detached/${token}" && echo wrote-detached`,
          profileDir,
        );
        expect(attack.stdout).not.toContain("wrote-detached");
        expect(existsSync(detachedProbe)).toBe(false);

        // The whole ~/.codepilot tree is host-only, so a sibling of the detached
        // dir is denied too. Scratch stays writable and is checked separately.
        const sibling = await runInSandbox(
          home,
          `echo x > "$HOME/.codepilot/projects/${stateRoot.split("/").pop()}/${token}-sibling" && echo wrote-sibling`,
          profileDir,
        );
        expect(sibling.stdout).not.toContain("wrote-sibling");
        expect(existsSync(siblingProbe)).toBe(false);
      } finally {
        rmSync(positiveFile, { force: true });
        rmSync(detachedProbe, { force: true });
        rmSync(siblingProbe, { force: true });
        rmSync(profileDir, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

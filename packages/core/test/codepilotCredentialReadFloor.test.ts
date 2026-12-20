// The 2026-12-10 incident: an agent hunting for an unconfigured image
// capability read ~/.codepilot/config.json (and would have read the upgrade
// backups next to it) with python inside an escalated shell, lifting provider
// key material into the transcript. These tests pin the closure of that
// blind spot: the key-bearing configs sit in the hard sensitive-read tier
// (file tools, bash token scan, and the OS jail), backup copies are covered
// by predicate + jail enumeration, the bash scan resolves tokens against
// `cd` targets, and the redaction floor catches the cpenc blob shape even
// when the read path is user-approved.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import {
  isCodepilotKeyConfigFile,
  SENSITIVE_READ_PATHS,
  sensitivePathHit,
  sensitiveReadPathsForJail,
} from "@codepilot/sandbox/sensitivePaths.js";
import { wrapCommand } from "@codepilot/sandbox/wrap.js";
import { bashSensitiveReadHit } from "@codepilot/permissions/bashRules.js";
import { redactSecrets } from "@codepilot/trust/redact.js";

const haveSandboxExec = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const home = homedir();

function runInSandbox(cwd: string, command: string): Promise<{ stdout: string; code: number | null }> {
  const policy = resolveSandbox({ mode: "workspace-write" }, cwd);
  mkdirSync(policy.privateTmpDir, { recursive: true });
  const wrapped = wrapCommand(command, policy);
  const text = typeof wrapped === "string" ? wrapped : wrapped.command;
  return new Promise((resolve) => {
    execFile(
      "/bin/sh",
      ["-c", text],
      { encoding: "utf8", timeout: 15_000 },
      (err, stdout) => {
        resolve({ stdout: String(stdout ?? ""), code: err ? ((err as { code?: number }).code ?? 1) : 0 });
      },
    );
  });
}

describe("codepilot credential read floor: inventory", () => {
  it("hard tier covers every key-bearing file under ~/.codepilot", () => {
    const hard = new Set(SENSITIVE_READ_PATHS);
    for (const name of [
      "config.json",
      "mcp.json",
      "kimi-oauth.json",
      "scheduler-shell-approval-key",
      "feishu",
      "server.json",
      "serve.json",
      "remote-control.json",
      "secrets",
    ]) {
      expect(hard.has(join(home, ".codepilot", name)), `hard tier missing ${name}`).toBe(true);
    }
  });

  it("sensitivePathHit denies reads of the live key-bearing configs", () => {
    for (const name of ["config.json", "mcp.json", "kimi-oauth.json"]) {
      const abs = join(home, ".codepilot", name);
      expect(sensitivePathHit(abs, "read", "/tmp"), name).not.toBeNull();
    }
  });
});

describe("codepilot credential read floor: backup copies", () => {
  it("predicate covers backup/rotated copies flat and nested, but not lookalikes", () => {
    expect(isCodepilotKeyConfigFile(join(home, ".codepilot", "config.json"))).toBe(true);
    expect(isCodepilotKeyConfigFile(join(home, ".codepilot", "config.json.pre-upgrade-1213"))).toBe(true);
    expect(isCodepilotKeyConfigFile(join(home, ".codepilot", "mcp.json.bak"))).toBe(true);
    expect(isCodepilotKeyConfigFile(join(home, ".codepilot", "backup", "config.json"))).toBe(true);
    // Lookalikes that are not config copies stay readable.
    expect(isCodepilotKeyConfigFile(join(home, ".codepilot", "mcp-trust.json"))).toBe(false);
    expect(isCodepilotKeyConfigFile(join(home, ".codepilot", "config.jsonnet"))).toBe(false);
    // The same basename outside ~/.codepilot is not the credential store.
    expect(isCodepilotKeyConfigFile(join("/tmp", "config.json.pre-upgrade"))).toBe(false);
    expect(isCodepilotKeyConfigFile(join(home, "project", "config.json"))).toBe(false);
  });

  it("sensitivePathHit denies reads of backup copies the static list cannot name", () => {
    const backup = join(home, ".codepilot", "config.json.pre-upgrade-9999");
    expect(sensitivePathHit(backup, "read", "/tmp")).not.toBeNull();
    const nested = join(home, ".codepilot", "app-backups", "mcp.json");
    expect(sensitivePathHit(nested, "read", "/tmp")).not.toBeNull();
  });

  it("sensitiveReadPathsForJail enumerates existing backup copies", () => {
    const dir = join(home, ".codepilot");
    mkdirSync(dir, { recursive: true });
    const backup = join(dir, "config.json.test-backup-probe");
    writeFileSync(backup, "{}");
    try {
      const paths = sensitiveReadPathsForJail();
      expect(paths).toContain(backup);
      expect(paths).toContain(join(dir, "config.json"));
    } finally {
      rmSync(backup, { force: true });
    }
  });
});

describe("codepilot credential read floor: bash token scan", () => {
  it("catches the incident shape: cd into ~/.codepilot then a relative read", () => {
    const incident =
      "cd ~/.codepilot && python3 - <<'PY'\nimport json\nd=json.load(open('config.json'))\nPY";
    expect(bashSensitiveReadHit(incident, "/workspace")).not.toBeNull();
  });

  it("catches direct absolute reads and home-unexpanded forms", () => {
    expect(bashSensitiveReadHit("cat ~/.codepilot/config.json", "/workspace")).not.toBeNull();
    expect(bashSensitiveReadHit("cat $HOME/.codepilot/mcp.json", "/workspace")).not.toBeNull();
  });

  it("does not flag ordinary config reads elsewhere", () => {
    expect(bashSensitiveReadHit("cat config.json", "/workspace")).toBeNull();
    expect(bashSensitiveReadHit("cd ~/project && cat package.json", "/workspace")).toBeNull();
  });
});

describe("codepilot credential redaction floor", () => {
  it("redacts cpenc blobs even when truncated mid-value", () => {
    const blob = "cpenc:v1:KuSxs3bnB2xAzb5yCHUKSFvSQDLQzzEehnjGDj9pwiEt6siRZo1pv496RbfXL3q5";
    // Truncated output (no closing quote) — the incident evasion shape.
    const truncated = `imageGen {"baseURL": "https://x/v1", "apiKey": "${blob.slice(0, 60)}`;
    const out = redactSecrets(truncated);
    expect(out).toContain("[REDACTED:cpenc]");
    expect(out).not.toContain("KuSxs3");
  });

  it("redacts python-repr single-quoted secrets", () => {
    const out = redactSecrets("{'apiKey': 'abcd1234abcd1234', 'model': 'x'}");
    expect(out).toContain("'apiKey': '[REDACTED]'");
    expect(out).not.toContain("abcd1234abcd1234");
    expect(out).toContain("'model': 'x'");
  });

  it("still redacts json secrets and key-shaped tokens", () => {
    expect(redactSecrets('"apiKey": "abcd1234abcd1234"')).toContain("[REDACTED]");
    expect(redactSecrets("sk-ant-abcdefghijklmnopqrstuvwxyz")).toContain("[REDACTED:anthropic-key]");
  });
});

describe("codepilot credential read floor machine probe (real sandbox-exec)", () => {
  it("denies a sandboxed read of ~/.codepilot/config.json while ordinary home reads succeed", async () => {
    if (!haveSandboxExec) return;
    const configPath = join(home, ".codepilot", "config.json");
    // This probe is read-only by design: a test must never write to the real
    // credential store it protects — overwriting config.json here once
    // destroyed a developer's live config. Byte counts reveal the read
    // outcome without exposing file content, so even a sandbox regression
    // cannot leak key material into test output.
    if (!existsSync(configPath)) return;
    const ordinaryProbe = join(home, `.codepilot-ordinary-probe-${process.pid}-${Date.now()}`);
    writeFileSync(ordinaryProbe, "plain\n");
    try {
      const probe = await runInSandbox(
        home,
        `cat "${ordinaryProbe}" >/dev/null 2>&1 && echo ordinary-read-ok; bytes=$(wc -c < "$HOME/.codepilot/config.json" 2>/dev/null | tr -d ' '); echo "config-read:\${bytes:-denied}"; echo probe-done`,
      );
      expect(probe.stdout).toContain("ordinary-read-ok");
      expect(probe.stdout).toContain("probe-done");
      expect(probe.stdout).toContain("config-read:denied");
    } finally {
      rmSync(ordinaryProbe, { force: true });
    }
  });

  it("denies a sandboxed read of a config backup copy existing at wrap time", async () => {
    if (!haveSandboxExec) return;
    const dir = join(home, ".codepilot");
    mkdirSync(dir, { recursive: true });
    const probeName = `config.json.probe-${process.pid}-${Date.now()}`;
    const canary = `cp-backup-canary-${Date.now()}`;
    writeFileSync(join(dir, probeName), `{"apiKey":"${canary}"}\n`);
    try {
      const probe = await runInSandbox(
        home,
        `cat "$HOME/.codepilot/${probeName}" 2>/dev/null; echo probe-done`,
      );
      expect(probe.stdout).toContain("probe-done");
      expect(probe.stdout).not.toContain(canary);
    } finally {
      rmSync(join(dir, probeName), { force: true });
    }
  });
});

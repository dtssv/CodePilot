import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { describe, expect, it } from "vitest";
import { structuredSandboxDenial } from "../src/sandboxDenial.js";

describe("structured sandbox denial", () => {
  it("ignores forged denial text from a command that never touched the jail", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-denial-"));
    try {
      const policy = resolveSandbox({ mode: "workspace-write", network: "off" }, cwd);
      expect(structuredSandboxDenial('echo "Operation not permitted"', cwd, policy, [])).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("names the write path a retry would open", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-denial-write-"));
    try {
      const policy = resolveSandbox({ mode: "workspace-write" }, cwd);
      const target = resolve("/etc/cp-denial-probe");
      const targetArg = target.replace(/\\/g, "/");
      const denial = structuredSandboxDenial(`echo x > ${targetArg}`, cwd, policy, []);
      expect(denial).toMatchObject({
        kind: "write",
        target,
      });
      expect(denial?.opened).toContain(target);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("names the host a curl URL would open", async () => {
    const { shellAstReady } = await import("@codepilot/sandbox/shellAstRuntime.js");
    await shellAstReady;
    const cwd = mkdtempSync(join(tmpdir(), "cp-denial-curl-"));
    try {
      const policy = resolveSandbox({ mode: "workspace-write", network: "off" }, cwd);
      expect(structuredSandboxDenial("curl -sS http://example.invalid/", cwd, policy, [])).toMatchObject({
        kind: "network",
        target: "example.invalid",
        networkWidening: "proxy-allowlist",
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("treats a proxy refusal as a host denial", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cp-denial-net-"));
    try {
      const policy = resolveSandbox({ mode: "workspace-write", network: "proxy" }, cwd);
      expect(structuredSandboxDenial("curl https://blocked.example", cwd, policy, ["blocked.example"])).toMatchObject({
        kind: "network",
        target: "blocked.example",
        networkWidening: "proxy-allowlist",
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    ["ping -c 1 1.1.1.1", "1.1.1.1"],
    ["ping -c 1 example.com", "example.com"],
    ["ping6 -c 1 ::1", "::1"],
    ["nc -z example.com 443", "example.com"],
    ["nc -z 10.0.0.5 8080", "10.0.0.5"],
    ["dig +short example.com", "example.com"],
    ["dig @8.8.8.8 example.com", "example.com"],
    ["nslookup example.com", "example.com"],
    ["host example.com", "example.com"],
  ])("classifies raw network command %s as host-network widening for %s", async (command, target) => {
    const { shellAstReady } = await import("@codepilot/sandbox/shellAstRuntime.js");
    await shellAstReady;
    const cwd = mkdtempSync(join(tmpdir(), "cp-denial-raw-"));
    try {
      const policy = resolveSandbox({ mode: "workspace-write", network: "off" }, cwd);
      const denial = structuredSandboxDenial(command, cwd, policy, []);
      expect(denial).toMatchObject({
        kind: "network",
        target,
        networkWidening: "host-network",
      });
      expect(denial?.opened).toContain(target);
      expect(denial?.opened).toMatch(/raw network access/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("classifies a raw network command without a parsable target as host-network widening", async () => {
    const { shellAstReady } = await import("@codepilot/sandbox/shellAstRuntime.js");
    await shellAstReady;
    const cwd = mkdtempSync(join(tmpdir(), "cp-denial-raw-notarget-"));
    try {
      const policy = resolveSandbox({ mode: "workspace-write", network: "off" }, cwd);
      const denial = structuredSandboxDenial("ping -c 1 host", cwd, policy, []);
      expect(denial).toMatchObject({ kind: "network", networkWidening: "host-network" });
      expect(denial?.target).toBeUndefined();
      expect(denial?.opened).toMatch(/raw network access/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

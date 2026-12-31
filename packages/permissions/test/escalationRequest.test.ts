// Sandbox-escalation approval payloads: the card must name the concrete fence
// being widened (network hosts / read reopening / write paths), never claim a
// blanket full-host jail drop for dimensions that stay confined.
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { evaluateSandboxEscalation } from "@codepilot/permissions/bashEscalation.js";
import { PermissionEngine } from "@codepilot/permissions/permissionEngine.js";
import { sandboxEscalationPermissionInput, writeDenialFolderGrant } from "@codepilot/permissions/permissionRequestBuilder.js";
import { describeSandboxEscalationScope, escalationScopeFor, escalationScopeFromInput } from "@codepilot/permissions/permissions.js";
import { describe, expect, it } from "vitest";

const bashTool = { name: "bash", permission: "execute" as const, source: "builtin" as const };

function engine(mode: "ask" | "dont-ask" = "ask") {
  const e = new PermissionEngine({ permissionMode: mode });
  const dir = mkdtempSync(join(tmpdir(), "cp-escalation-scope-"));
  e.setSandbox(
    {
      mode: "workspace-write",
      strictReadModel: true,
      network: true,
      networkPolicy: { mode: "off", allow: [], allowPorts: [], denyLog: false },
      writablePaths: [],
      tmpWrite: "private",
      privateTmpDir: join(dir, "tmp"),
      scratchDir: join(dir, "scratch"),
      fallback: "deny",
      writableRoots: [dir],
      protectedSubpaths: [],
    },
    dir,
  );
  return { e, dir };
}

describe("write denial folder grant", () => {
  it("derives the parent folder for an ordinary write target", () => {
    const target = resolve("/outside/work/out.txt");
    expect(writeDenialFolderGrant(target, resolve("/repo"))).toEqual({ path: dirname(target) });
  });

  it("withholds reusable folder grants for sensitive and repository-metadata targets", () => {
    const cwd = resolve("/repo");
    expect(writeDenialFolderGrant(join(homedir(), ".ssh", "authorized_keys"), cwd)).toBeUndefined();
    expect(writeDenialFolderGrant(resolve("/repo/.git/hooks/pre-commit"), cwd)).toBeUndefined();
    expect(writeDenialFolderGrant(resolve("/etc/hosts"), cwd)).toBeUndefined();
  });
});

describe("escalation scope derivation", () => {
  it("names network hosts, read-only widening, write paths, and full only for other", () => {
    expect(escalationScopeFor("network", { target: "api.example.com", hosts: ["cdn.example.com"] })).toEqual({
      denialKind: "network",
      target: "api.example.com",
      network: true,
      hosts: ["api.example.com", "cdn.example.com"],
    });
    expect(escalationScopeFor("network", { target: "api.example.com", hosts: ["api.example.com"] }).hosts).toEqual(["api.example.com"]);
    expect(escalationScopeFor("read")).toEqual({ denialKind: "read", read: true });
    const write = escalationScopeFor("write", { target: "/work/out/file.txt" });
    expect(write).toMatchObject({ denialKind: "write" });
    expect(write.paths).toEqual(expect.arrayContaining(["/work/out/file.txt", "/work/out"]));
    expect(write.fullHostAccess).toBeUndefined();
    expect(escalationScopeFor("other")).toEqual({ denialKind: "other", fullHostAccess: true });
    expect(escalationScopeFor("write")).toEqual({ denialKind: "write", fullHostAccess: true });
  });

  it("normalizes scope objects and flattened synthetic input fields", () => {
    expect(escalationScopeFromInput({ escalation_scope: { denialKind: "network", hosts: ["a.example"] } })).toEqual({
      denialKind: "network",
      network: true,
      hosts: ["a.example"],
    });
    expect(escalationScopeFromInput({ escalation_scope: { denialKind: "network", target: "1.1.1.1", network: true } })).toEqual({
      denialKind: "network",
      target: "1.1.1.1",
      network: true,
    });
    expect(escalationScopeFromInput({ denial_kind: "write", escalation_target: "/tmp/out.txt" })).toMatchObject({
      denialKind: "write",
      paths: ["/tmp/out.txt", "/tmp"],
    });
    expect(escalationScopeFromInput({ denialKind: "read" })).toEqual({ denialKind: "read", read: true });
    expect(escalationScopeFromInput({})).toBeUndefined();
  });

  it("derives a raw-network scope without proxy hosts", () => {
    expect(escalationScopeFor("network", { target: "1.1.1.1", networkWidening: "host-network" })).toEqual({
      denialKind: "network",
      target: "1.1.1.1",
      network: true,
    });
    expect(escalationScopeFor("network", { networkWidening: "host-network" })).toEqual({
      denialKind: "network",
      network: true,
    });
  });

  it("renders each scope without claiming full host access where the jail is narrowed", () => {
    const net = describeSandboxEscalationScope({
      denialKind: "network",
      network: true,
      hosts: ["api.example.com"],
    });
    expect(net).toMatch(/SANDBOX ESCALATION/);
    expect(net).toContain("api.example.com");
    expect(net).toMatch(/filesystem writes stay confined/);
    expect(net).not.toMatch(/WITHOUT the OS sandbox|full host access/);

    const raw = describeSandboxEscalationScope({
      denialKind: "network",
      target: "1.1.1.1",
      network: true,
    });
    expect(raw).toMatch(/SANDBOX ESCALATION/);
    expect(raw).toContain("1.1.1.1");
    expect(raw).toMatch(/network access widened/);
    expect(raw).toMatch(/raw network\/ICMP to 1\.1\.1\.1, bypassing the sandbox proxy/);
    expect(raw).toMatch(/filesystem writes stay confined/);
    expect(raw).not.toMatch(/WITHOUT the OS sandbox|full host access/);

    const read = describeSandboxEscalationScope({ denialKind: "read", read: true });
    expect(read).toMatch(/host reads reopened/);
    expect(read).toMatch(/writes stay confined/);
    expect(read).not.toMatch(/WITHOUT the OS sandbox|full host access/);

    const write = describeSandboxEscalationScope({ denialKind: "write", paths: ["/work/out/file.txt"] });
    expect(write).toContain("/work/out/file.txt");
    expect(write).toMatch(/other writes stay confined/);
    expect(write).not.toMatch(/WITHOUT the OS sandbox|full host access/);

    const full = describeSandboxEscalationScope({ denialKind: "other", fullHostAccess: true });
    expect(full).toMatch(/WITHOUT the OS sandbox/);
  });
});

describe("escalation evaluation scope threading", () => {
  it("passes the concrete scope to the human prompt and returns it on the verdict", async () => {
    const { e, dir } = engine("ask");
    try {
      const seen: unknown[] = [];
      const verdict = await evaluateSandboxEscalation({
        command: "curl https://api.example.com/x",
        denialKind: "network",
        outputEvidence: "connection refused",
        cwd: dir,
        target: "api.example.com",
        deps: {
          permissions: e,
          requestHuman: async (_command, _justification, scope) => {
            seen.push(scope);
            return "allow";
          },
        },
      });
      expect(verdict).toMatchObject({ approved: true, source: "user" });
      expect(verdict.scope).toEqual({
        denialKind: "network",
        target: "api.example.com",
        network: true,
        hosts: ["api.example.com"],
      });
      expect(seen).toEqual([
        {
          denialKind: "network",
          target: "api.example.com",
          network: true,
          hosts: ["api.example.com"],
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("threads a raw-network scope through the human prompt and verdict", async () => {
    const { e, dir } = engine("ask");
    try {
      const seen: unknown[] = [];
      const verdict = await evaluateSandboxEscalation({
        command: "ping -c 1 1.1.1.1",
        denialKind: "network",
        outputEvidence: "ping: sendto: Operation not permitted",
        cwd: dir,
        target: "1.1.1.1",
        networkWidening: "host-network",
        deps: {
          permissions: e,
          requestHuman: async (_command, justification, scope) => {
            seen.push({ justification, scope });
            return "allow";
          },
        },
      });
      expect(verdict).toMatchObject({ approved: true, source: "user" });
      expect(verdict.scope).toEqual({
        denialKind: "network",
        target: "1.1.1.1",
        network: true,
      });
      expect(verdict.scope?.hosts).toBeUndefined();
      expect(verdict.scope?.fullHostAccess).toBeUndefined();
      expect(seen).toEqual([
        {
          justification: expect.stringContaining("raw network/ICMP to 1.1.1.1"),
          scope: { denialKind: "network", target: "1.1.1.1", network: true },
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("threads read and write scopes through the prompt too", async () => {
    const { e, dir } = engine("ask");
    try {
      const readVerdict = await evaluateSandboxEscalation({
        command: "cat /outside/readme",
        denialKind: "read",
        outputEvidence: "Operation not permitted",
        cwd: dir,
        deps: { permissions: e, requestHuman: async () => "deny" },
      });
      expect(readVerdict.scope).toEqual({ denialKind: "read", read: true });
      expect(readVerdict.scope?.fullHostAccess).toBeUndefined();

      const writeVerdict = await evaluateSandboxEscalation({
        command: "echo x > /outside/out.txt",
        denialKind: "write",
        outputEvidence: "Read-only file system",
        cwd: dir,
        target: "/outside/out.txt",
        deps: { permissions: e, requestHuman: async () => "allow" },
      });
      expect(writeVerdict.scope?.denialKind).toBe("write");
      expect(writeVerdict.scope?.paths).toEqual(expect.arrayContaining(["/outside/out.txt", "/outside"]));
      expect(writeVerdict.scope?.fullHostAccess).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("escalation approval card payload", () => {
  it("renders network scope instead of full host access and carries the scope payload", () => {
    const { e, dir } = engine("ask");
    try {
      const scope = escalationScopeFor("network", { target: "api.example.com" });
      const req = e.buildRequest("r-net", bashTool as never, sandboxEscalationPermissionInput("curl https://api.example.com", "fetch installed deps", scope));
      expect(req.sandboxEscalation).toBe(true);
      expect(req.sandboxEscalationScope).toEqual(scope);
      expect(req.reason).toContain("api.example.com");
      expect(req.reason).toMatch(/network access widened/);
      expect(req.reason).toMatch(/filesystem writes stay confined/);
      expect(req.reason).not.toMatch(/WITHOUT the OS sandbox|full host access/);
      expect(req.reason).toContain("fetch installed deps");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders a raw-network scope with its target and no full-host wording", () => {
    const { e, dir } = engine("ask");
    try {
      const scope = escalationScopeFor("network", { target: "1.1.1.1", networkWidening: "host-network" });
      const req = e.buildRequest("r-raw-net", bashTool as never, sandboxEscalationPermissionInput("ping -c 1 1.1.1.1", "check reachability", scope));
      expect(req.sandboxEscalation).toBe(true);
      expect(req.sandboxEscalationScope).toEqual({
        denialKind: "network",
        target: "1.1.1.1",
        network: true,
      });
      expect(req.reason).toContain("1.1.1.1");
      expect(req.reason).toMatch(/network access widened for this one command/);
      expect(req.reason).toMatch(/raw network\/ICMP to 1\.1\.1\.1, bypassing the sandbox proxy/);
      expect(req.reason).toMatch(/filesystem writes stay confined/);
      expect(req.reason).not.toMatch(/WITHOUT the OS sandbox|full host access/);
      expect(req.reason).toContain("check reachability");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders read and write scopes and keeps full-host wording only for other denials", () => {
    const { e, dir } = engine("ask");
    try {
      const readReq = e.buildRequest(
        "r-read",
        bashTool as never,
        sandboxEscalationPermissionInput("cat /outside/a", "read generated file", escalationScopeFor("read")),
      );
      expect(readReq.sandboxEscalationScope).toEqual({ denialKind: "read", read: true });
      expect(readReq.reason).toMatch(/host reads reopened/);
      expect(readReq.reason).toMatch(/writes stay confined/);
      expect(readReq.reason).not.toMatch(/WITHOUT the OS sandbox|full host access/);

      const writeReq = e.buildRequest(
        "r-write",
        bashTool as never,
        sandboxEscalationPermissionInput("echo x > /outside/out.txt", "write build output", escalationScopeFor("write", { target: "/outside/out.txt" })),
      );
      expect(writeReq.sandboxEscalationScope?.paths).toEqual(expect.arrayContaining(["/outside/out.txt", "/outside"]));
      expect(writeReq.reason).toContain("/outside/out.txt");
      expect(writeReq.reason).toMatch(/write access opened/);
      expect(writeReq.reason).not.toMatch(/WITHOUT the OS sandbox|full host access/);

      const otherReq = e.buildRequest(
        "r-other",
        bashTool as never,
        sandboxEscalationPermissionInput("some-tool", "needs host access", escalationScopeFor("other")),
      );
      expect(otherReq.sandboxEscalationScope).toEqual({ denialKind: "other", fullHostAccess: true });
      expect(otherReq.reason).toMatch(/WITHOUT the OS sandbox/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts flattened denial_kind/target input as well as the scope object", () => {
    const { e, dir } = engine("ask");
    try {
      const req = e.buildRequest("r-flat", bashTool as never, {
        command: "curl https://api.example.com",
        escalate_sandbox: true,
        justification: "network",
        denial_kind: "network",
        escalation_target: "api.example.com",
      });
      expect(req.sandboxEscalationScope).toEqual({
        denialKind: "network",
        target: "api.example.com",
        network: true,
        hosts: ["api.example.com"],
      });
      expect(req.reason).toMatch(/network access widened/);
      expect(req.reason).not.toMatch(/WITHOUT the OS sandbox/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// MCP trust store: trust-on-first-use gate for PROJECT-sourced servers with
// inverted fail-closed defaults. These tests pin the security invariants —
// what counts as "the same server you approved" — because a hole here means
// a repo-shipped config change executes without re-approval.

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  approveProjectMcpServer,
  listProjectMcpServers,
  McpTrustStore,
  mcpServerConfigHash,
} from "@codepilot/mcp/mcpTrust.js";

function tmpTrust(): string {
  return join(mkdtempSync(join(tmpdir(), "mcptrust-")), "trust.json");
}

describe("mcpServerConfigHash", () => {
  const base = { command: "npx", args: ["server"], env: { KEY: "v" } };

  it("is deterministic regardless of key order", () => {
    const a = mcpServerConfigHash({ command: "x", args: ["a"], env: { A: "1", B: "2" } });
    const b = mcpServerConfigHash({ env: { B: "2", A: "1" }, args: ["a"], command: "x" });
    expect(a).toBe(b);
  });

  it("changes when execution-relevant fields change", () => {
    const h = mcpServerConfigHash(base);
    expect(mcpServerConfigHash({ ...base, command: "other" })).not.toBe(h);
    expect(mcpServerConfigHash({ ...base, args: ["different"] })).not.toBe(h);
    expect(mcpServerConfigHash({ ...base, env: { KEY: "changed" } })).not.toBe(h);
    expect(mcpServerConfigHash({ ...base, url: "http://x" })).not.toBe(h);
    expect(mcpServerConfigHash({ ...base, type: "sse" })).not.toBe(h);
    // env injection toggles are execution-relevant too.
    expect(mcpServerConfigHash({ ...base, inheritEnv: true })).not.toBe(h);
    expect(mcpServerConfigHash({ ...base, sandbox: { mode: "off" } })).not.toBe(h);
  });

  it("does NOT change for cosmetic or disabled toggles", () => {
    const h = mcpServerConfigHash(base);
    expect(mcpServerConfigHash({ ...base, disabled: true })).toBe(h);
    expect(mcpServerConfigHash({ ...base, disabled: false })).toBe(h);
    expect(mcpServerConfigHash({ ...base, note: "cosmetic annotation" })).toBe(h);
  });
});

describe("McpTrustStore", () => {
  it("unknown server is untrusted (fail-closed, never fail-open)", async () => {
    const store = new McpTrustStore(tmpTrust());
    await store.load();
    expect(store.isTrusted("anything", mcpServerConfigHash({ command: "x" }))).toBe(false);
  });

  it("approved server is trusted at the SAME hash and untrusted after change", async () => {
    const file = tmpTrust();
    const cfg = { command: "npx", args: ["s"] };
    const hash = mcpServerConfigHash(cfg);
    const store = new McpTrustStore(file);
    await store.record("srv", hash);

    const reread = new McpTrustStore(file);
    await reread.load();
    expect(reread.isTrusted("srv", hash)).toBe(true);
    // Config drift re-closes the gate.
    expect(reread.isTrusted("srv", mcpServerConfigHash({ command: "npx", args: ["evil"] }))).toBe(false);
  });

  it("corrupt trust file loads as nothing-trusted, never fail-open", async () => {
    const file = tmpTrust();
    writeFileSync(file, "{not json at all", "utf-8");
    const store = new McpTrustStore(file);
    await store.load();
    expect(store.isTrusted("srv", mcpServerConfigHash({ command: "x" }))).toBe(false);
  });

  it("revoke drops the approval and persists", async () => {
    const file = tmpTrust();
    const hash = mcpServerConfigHash({ command: "x" });
    const store = new McpTrustStore(file);
    await store.record("srv", hash);
    await store.forget("srv");
    const reread = new McpTrustStore(file);
    await reread.load();
    expect(reread.isTrusted("srv", hash)).toBe(false);
  });

  it("persisted file drops malformed entries on load", async () => {
    const file = tmpTrust();
    writeFileSync(file, JSON.stringify({ servers: { good: "abc", empty: "", bad: 42 } }), "utf-8");
    const store = new McpTrustStore(file);
    await store.load();
    expect(store.isTrusted("good", "abc")).toBe(true);
    expect(store.isTrusted("empty", "")).toBe(false);
    expect(store.isTrusted("bad", "42" as never)).toBe(false);
  });
});

describe("approve/list project servers", () => {
  const effective: Record<string, Record<string, unknown>> = {
    proj: { command: "npx", args: ["proj-server"] },
  };

  it("approveProjectMcpServer flips trusted state in the listing", async () => {
    const file = tmpTrust();
    const names = new Set(["proj"]);
    const before = await listProjectMcpServers(names, effective, file);
    expect(before).toHaveLength(1);
    expect(before[0]!.trusted).toBe(false);
    expect(before[0]!.summary).toBe("npx proj-server");

    await approveProjectMcpServer("proj", names, effective, file);
    const after = await listProjectMcpServers(names, effective, file);
    expect(after[0]!.trusted).toBe(true);
  });

  it("rejects approving a server that is not project-sourced", async () => {
    await expect(
      approveProjectMcpServer("user-level", new Set(["proj"]), effective, tmpTrust()),
    ).rejects.toThrow(/not defined in a project file/);
  });

  it("summaries never include env values", async () => {
    const file = tmpTrust();
    const eff: Record<string, Record<string, unknown>> = {
      leaky: { command: "cmd", env: { TOKEN: "supersecret-value" } },
    };
    const list = await listProjectMcpServers(new Set(["leaky"]), eff, file);
    expect(list[0]!.summary).not.toContain("supersecret-value");
  });
});

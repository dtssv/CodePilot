// Override/fallback two-bucket semantics: config rules are override-strength,
// session "always" grants are fallback — they settle asks and never overturn
// a config deny, an override allow, or the execution-time floors.

import { describe, expect, it } from "vitest";
import { z } from "zod";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ToolDef } from "../src/types.js";

function makeTool(name: string, permission: "read" | "write" | "execute" | "network"): ToolDef {
  return {
    name,
    description: "",
    inputSchema: z.object({}).passthrough(),
    permission,
    execute: async () => ({ content: "" }),
  };
}

const bash = makeTool("bash", "execute");
const writeFile = makeTool("write_file", "write");

function engine(permissions: { allow?: string[]; ask?: string[]; deny?: string[] }, mode: "ask" | "auto-edit" | "yolo" = "ask") {
  return new PermissionEngine({
    permissionMode: mode,
    permissions: {
      allow: permissions.allow ?? [],
      ask: permissions.ask ?? [],
      deny: permissions.deny ?? [],
    },
  });
}

describe("override/fallback split", () => {
  it("config deny wins over an earlier session always-allow", () => {
    const e = engine({ deny: ["bash(rm *)"] });
    e.addSessionRule("bash(rm -rf /tmp/x)");
    const r = e.preflightDetailed(bash, { command: "rm -rf /tmp/x" });
    expect(r.decision).toBe("deny");
  });

  it("config deny on a file tool wins over a session always-allow", () => {
    const e = engine({ deny: ["write_file"] });
    e.addSessionRule("write_file(src/*)");
    expect(e.preflightDetailed(writeFile, { path: "src/a.ts" }).decision).toBe("deny");
  });

  it("session always-allow settles a plain ask", () => {
    const e = engine({});
    e.addSessionRule("bash(npm test)");
    const r = e.preflightDetailed(bash, { command: "npm test" });
    expect(r.decision).toBe("allow");
    expect(r.provenance.kind).toBe("fallback-allow");
  });

  it("session always-allow settles a broad config ask covering the exact command", () => {
    const e = engine({ ask: ["bash(npm *)"] });
    e.addSessionRule("bash(npm test)");
    const r = e.preflightDetailed(bash, { command: "npm test" });
    expect(r.decision).toBe("allow");
    expect(r.provenance.kind).toBe("fallback-allow");
  });

  it("a bash chain covered partly by config and partly by session rules is covered", () => {
    const e = engine({ allow: ["bash(npm test *)"] });
    e.addSessionRule("bash(cp *)");
    // npm test is not read-only; the chain needs both buckets to cover it.
    const r = e.preflightDetailed(bash, {
      command: "npm test -- --run && cp x y",
    });
    expect(r.decision).toBe("allow");
  });

  it("fallback never settles the sensitive-path floor", () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-t8-"));
    try {
      const e = engine({});
      e.addSessionRule("write_file");
      const r = e.preflightDetailed(writeFile, {
        path: join(dir, "..", ".ssh", "x"),
      });
      // ~/.ssh is a sensitive read/write root: floor ask survives the grant.
      const ssh = e.preflightDetailed(writeFile, {
        path: `${process.env.HOME}/.ssh/notes`,
      });
      expect(ssh.decision).toBe("ask");
      void r;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fallback settles a scoped dangerous command but not a blanket bash grant", () => {
    const precise = engine({});
    precise.addSessionRule("bash(rm -rf ./tmp/x)");
    expect(precise.preflightDetailed(bash, { command: "rm -rf ./tmp/x" }).decision).toBe("allow");

    const scoped = engine({});
    scoped.addSessionRule("bash(rm *)");
    expect(scoped.preflightDetailed(bash, { command: "rm -rf ./tmp/x" }).decision).toBe("allow");

    const blanket = engine({});
    blanket.addSessionRule("bash");
    expect(blanket.preflightDetailed(bash, { command: "rm -rf /" }).decision).toBe("ask");
  });

  it("high-risk stripping drops fallback grants only when dropSessionAllows is set", () => {
    const kept = engine({});
    kept.addSessionRule("bash(npm test)");
    kept.setIgnorePersistedAllows(true);
    expect(kept.preflightDetailed(bash, { command: "npm test" }).decision).toBe("allow");

    const dropped = engine({});
    dropped.addSessionRule("bash(npm test)");
    dropped.setIgnorePersistedAllows(true, { dropSessionAllows: true });
    expect(dropped.preflightDetailed(bash, { command: "npm test" }).decision).toBe("ask");
  });

  it("config allow keeps override strength for the same pattern", () => {
    const e = engine({ allow: ["bash(npm test)"] });
    const r = e.preflightDetailed(bash, { command: "npm test" });
    expect(r.decision).toBe("allow");
    expect(r.provenance.kind).toBe("allow-rule");
  });
});

// Workspace-boundary policy: a first-class switch for how reads/writes outside
// the working set (cwd + extra working dirs + sandbox writable roots + delivery
// roots) are handled. `ask` (default) keeps the write prompt flow; `deny-write`
// hard-denies out-of-boundary writes; `deny-read-write` denies reads too. Reads
// are allowed by default (sandbox read fences and the sensitive-read floor
// remain the enforcement point); explicit `workspaceBoundaryRead: "ask"`
// restores the prompt.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractRedirectWriteTargets } from "@codepilot/permissions/commandSafety.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { ToolDef } from "../src/types.js";

const CWD = "/repo/project";

function makeTool(name: string, perm: "read" | "write" | "execute" | "network"): ToolDef {
  return {
    name,
    description: "test",
    inputSchema: z.object({}),
    permission: perm,
    async execute() {
      return { content: "ok" };
    },
  };
}

/** An engine wired with a sandbox so the working set is cwd-based. */
function engine(boundary: "ask" | "deny-write" | "deny-read-write", extra?: string[], readBoundary: "allow" | "ask" = "allow"): PermissionEngine {
  const e = new PermissionEngine({
    permissionMode: "yolo", // prove the floor beats even yolo
    permissions: {
      workspaceBoundary: boundary,
      workspaceBoundaryRead: readBoundary,
      additionalWorkingDirectories: extra,
    },
  });
  e.setSandbox(resolveSandbox({ mode: "workspace-write" }, CWD), CWD, {
    osEnforced: true,
  });
  return e;
}

describe("workspaceBoundary — default ask", () => {
  it("does not hard-deny an out-of-boundary write (keeps the ask flow)", () => {
    const e = engine("ask");
    const w = makeTool("write_file", "write");
    // Under yolo + ask boundary, an out-of-root write forces "ask" (the
    // sandbox-expand path), never a boundary deny.
    const d = e.preflight(w, { path: "/opt/outside/x.txt" });
    expect(d).toBe("ask");
  });

  it("allows an out-of-boundary read by default", () => {
    const e = engine("ask");
    const r = makeTool("read_file", "read");
    expect(e.preflight(r, { path: "/opt/outside/x.txt" })).toMatchObject({ decision: "allow" });
  });

  it("allows an in-boundary read without prompting", () => {
    const e = engine("ask");
    const r = makeTool("read_file", "read");
    const d = e.preflight(r, { path: `${CWD}/src/a.ts` });
    expect(d).toMatchObject({ decision: "allow" });
  });
});

describe("workspaceBoundary — deny-write", () => {
  it("hard-denies a write outside the working set", () => {
    const e = engine("deny-write");
    const w = makeTool("write_file", "write");
    const d = e.preflight(w, { path: "/opt/outside/x.txt" });
    expect(d).toMatchObject({ decision: "deny" });
    expect((d as { reason: string }).reason).toMatch(/workspace boundary \(deny-write\)/);
  });

  it("allows a write inside cwd", () => {
    const e = engine("deny-write");
    const w = makeTool("write_file", "write");
    const d = e.preflight(w, { path: `${CWD}/src/a.ts` });
    // Inside the sandbox + yolo → allowed, not denied.
    expect(d).not.toBe("ask");
    expect((d as { decision: string }).decision).toBe("allow");
  });

  it("allows a write inside a configured extra working directory", () => {
    const e = engine("deny-write", ["/data/shared"]);
    const w = makeTool("write_file", "write");
    const d = e.preflight(w, { path: "/data/shared/out.txt" });
    expect((d as { decision: string }).decision).toBe("allow");
  });

  it("allows an out-of-boundary READ under deny-write by default", () => {
    // deny-write only hard-denies writes; reads default to workspaceBoundaryRead=allow.
    const e = engine("deny-write");
    const r = makeTool("read_file", "read");
    const d = e.preflight(r, { path: "/opt/outside/x.txt" });
    expect(d).toMatchObject({ decision: "allow" });
  });

  it("asks for an out-of-boundary READ when workspaceBoundaryRead=ask", () => {
    const e = engine("deny-write", undefined, "ask");
    const r = makeTool("read_file", "read");
    const d = e.preflight(r, { path: "/opt/outside/x.txt" });
    expect(d).toBe("ask");
  });

  it("hard-denies a bash command that redirects output outside the boundary", () => {
    const e = engine("deny-write");
    const b = makeTool("bash", "execute");
    const d = e.preflight(b, { command: "echo hi > /opt/outside/out.txt" });
    expect(d).toMatchObject({ decision: "deny" });
    expect((d as { reason: string }).reason).toMatch(/workspace boundary/);
  });

  it("allows a bash redirect that stays inside cwd", () => {
    const e = engine("deny-write");
    const b = makeTool("bash", "execute");
    const d = e.preflight(b, { command: `echo hi > ${CWD}/out.txt` });
    expect((d as { decision: string }).decision).toBe("allow");
  });
});

describe("workspaceBoundary — deny-read-write", () => {
  it("hard-denies an out-of-boundary read", () => {
    const e = engine("deny-read-write");
    const r = makeTool("read_file", "read");
    const d = e.preflight(r, { path: "/opt/outside/x.txt" });
    expect(d).toMatchObject({ decision: "deny" });
    expect((d as { reason: string }).reason).toMatch(/deny-read-write/);
  });

  it("allows an in-boundary read", () => {
    const e = engine("deny-read-write");
    const r = makeTool("read_file", "read");
    const d = e.preflight(r, { path: `${CWD}/src/a.ts` });
    expect(d).toMatchObject({ decision: "allow" });
  });

  it("still denies an out-of-boundary write", () => {
    const e = engine("deny-read-write");
    const w = makeTool("write_file", "write");
    const d = e.preflight(w, { path: "/opt/outside/x.txt" });
    expect(d).toMatchObject({ decision: "deny" });
  });
});

describe("workspaceBoundary — delivery roots count as in-boundary", () => {
  it("allows a write under a granted delivery root", () => {
    const e = engine("deny-write");
    e.setDeliveryRoots(["/deliver/here"]);
    const w = makeTool("write_file", "write");
    const d = e.preflight(w, { path: "/deliver/here/report.md" });
    expect((d as { decision: string }).decision).toBe("allow");
  });

  it("allows a write under a runtime-added working directory", () => {
    const e = engine("deny-write");
    e.addWorkingDirectory("/later/added");
    const w = makeTool("write_file", "write");
    const d = e.preflight(w, { path: "/later/added/x.txt" });
    expect((d as { decision: string }).decision).toBe("allow");
  });
});

describe("deny rules still win over the boundary floor", () => {
  it("a deny rule outranks an in-boundary write", () => {
    const e = new PermissionEngine({
      permissionMode: "yolo",
      permissions: { workspaceBoundary: "deny-write", deny: ["write_file"] },
    });
    e.setSandbox(resolveSandbox({ mode: "workspace-write" }, CWD), CWD, {
      osEnforced: true,
    });
    const w = makeTool("write_file", "write");
    const d = e.preflight(w, { path: `${CWD}/in.txt` });
    expect(d).toMatchObject({ decision: "deny" });
    expect((d as { reason: string }).reason).toMatch(/matched deny rule/);
  });
});

describe("workspace boundary defaults and cross-workspace targets", () => {
  it("allows outside-workspace reads by default", () => {
    const e = new PermissionEngine({ permissionMode: "yolo" });
    e.setSandbox(resolveSandbox({ mode: "workspace-write" }, CWD), CWD, { osEnforced: true });
    const read = makeTool("read_file", "read");
    expect(e.preflight(read, { path: "/opt/outside/x.txt" })).toMatchObject({ decision: "allow" });
    expect(e.askSeverity(read, { path: "/opt/outside/x.txt" })).toBe("soft");
  });

  it("keeps the hard ask when workspaceBoundaryRead is explicitly ask", () => {
    const e = new PermissionEngine({ permissionMode: "yolo", permissions: { workspaceBoundaryRead: "ask" } });
    e.setSandbox(resolveSandbox({ mode: "workspace-write" }, CWD), CWD, { osEnforced: true });
    const read = makeTool("read_file", "read");
    expect(e.preflight(read, { path: "/opt/outside/x.txt" })).toBe("ask");
    expect(e.askSeverity(read, { path: "/opt/outside/x.txt" })).toBe("hard");
  });

  it("checks the cwd alias on glob and grep when reads are explicitly ask", () => {
    const e = engine("ask", undefined, "ask");
    for (const name of ["glob", "grep"]) {
      expect(e.preflight(makeTool(name, "read"), { cwd: "/opt/outside" })).toBe("ask");
      expect(e.preflight(makeTool(name, "read"), { cwd: `${CWD}/src` })).not.toBe("ask");
    }
    const deny = engine("deny-read-write");
    for (const name of ["glob", "grep"]) {
      expect(deny.preflight(makeTool(name, "read"), { cwd: "/opt/outside" })).toMatchObject({ decision: "deny" });
    }
  });

  it("asks for shell cwd, cd targets, and existing external read arguments when explicitly ask", () => {
    const e = engine("ask", undefined, "ask");
    const bash = makeTool("bash", "execute");
    expect(e.preflight(bash, { command: "ls", cwd: "/opt/outside" })).toBe("ask");
    expect(e.preflight(bash, { command: "cd /opt/outside && ls" })).toBe("ask");

    const dir = mkdtempSync(join(tmpdir(), "cp-boundary-read-"));
    try {
      const file = join(dir, "note.txt");
      writeFileSync(file, "hello");
      const shellFile = file.replace(/\\/g, "/");
      expect(e.preflight(bash, { command: `cat "${shellFile}"` })).toBe("ask");
      expect(e.preflight(bash, { command: `cat < "${shellFile}"` })).toBe("ask");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows shell external reads by default", () => {
    const e = engine("ask");
    const bash = makeTool("bash", "execute");
    const dir = mkdtempSync(join(tmpdir(), "cp-boundary-read-default-"));
    try {
      const file = join(dir, "note.txt");
      writeFileSync(file, "hello");
      const shellFile = file.replace(/\\/g, "/");
      expect(e.preflight(bash, { command: `ls`, cwd: "/opt/outside" })).toMatchObject({ decision: "allow" });
      expect(e.preflight(bash, { command: `cd /opt/outside && ls` })).toMatchObject({ decision: "allow" });
      expect(e.preflight(bash, { command: `cat "${shellFile}"` })).toMatchObject({ decision: "allow" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("asks for harness_bridge cwd outside the workspace when reads are explicitly ask", () => {
    const e = engine("ask", undefined, "ask");
    const harness = makeTool("harness_bridge", "execute");
    expect(e.preflight(harness, { harness: "codex", prompt: "x", cwd: "/opt/outside" })).toBe("ask");
    expect(e.preflight(harness, { harness: "codex", prompt: "x", cwd: `${CWD}/sub` })).not.toBe("ask");
  });

  it("asks for shell writes outside the workspace when no OS jail is enforced", () => {
    const e = new PermissionEngine({ permissionMode: "yolo", permissions: { workspaceBoundary: "ask" } });
    const bash = makeTool("bash", "execute");
    const d = e.preflightDetailed(bash, { command: "echo hi > /opt/outside/out.txt" });
    expect(d.decision).toBe("ask");
    expect(d.provenance).toMatchObject({ kind: "workspace-boundary", detail: "write-ask" });
    expect(d.provenance.subject).toMatch(/out\.txt$/);
    expect(e.askSeverity(bash, { command: "echo hi > /opt/outside/out.txt" })).toBe("hard");
    // File-mutating programs are write targets too (not only redirections).
    expect(e.preflight(bash, { command: "touch /opt/outside/new.txt" })).toBe("ask");
    expect(e.preflight(bash, { command: "rm -rf /opt/outside/tree" })).toBe("ask");
  });

  it("allows reads under granted delivery roots", () => {
    const e = engine("ask");
    e.setDeliveryRoots(["/deliver/here"]);
    expect(e.preflight(makeTool("read_file", "read"), { path: "/deliver/here/report.md" })).toMatchObject({ decision: "allow" });
  });

  it("honors the explicit workspaceBoundaryRead=allow override", () => {
    const e = new PermissionEngine({ permissionMode: "yolo", permissions: { workspaceBoundary: "ask", workspaceBoundaryRead: "allow" } });
    e.setSandbox(resolveSandbox({ mode: "workspace-write" }, CWD), CWD, { osEnforced: true });
    expect(e.preflight(makeTool("read_file", "read"), { path: "/opt/outside/x.txt" })).toMatchObject({ decision: "allow" });
  });

  it("extracts notebook_path for write-boundary checks", () => {
    const deny = engine("deny-write");
    expect(deny.preflight(makeTool("notebook_edit", "write"), { notebook_path: "/opt/outside/x.ipynb" })).toMatchObject({ decision: "deny" });
  });
});

describe("extractRedirectWriteTargets", () => {
  it("pulls simple > and >> targets", () => {
    expect(extractRedirectWriteTargets("echo hi > out.txt")).toEqual(["out.txt"]);
    expect(extractRedirectWriteTargets("cat a >> log")).toEqual(["log"]);
  });

  it("handles fd-prefixed and &> redirects", () => {
    expect(extractRedirectWriteTargets("cmd 2> err.log")).toEqual(["err.log"]);
    expect(extractRedirectWriteTargets("cmd &> all.log")).toEqual(["all.log"]);
  });

  it("strips quotes around the target", () => {
    expect(extractRedirectWriteTargets('echo x > "with space.txt"')).toEqual(["with space.txt"]);
    expect(extractRedirectWriteTargets("echo x > 'q.txt'")).toEqual(["q.txt"]);
  });

  it("skips /dev/null and fd duplication", () => {
    expect(extractRedirectWriteTargets("cmd > /dev/null 2>&1")).toEqual([]);
    expect(extractRedirectWriteTargets("cmd 2>&1")).toEqual([]);
  });

  it("skips targets built from variables or substitution (not resolvable)", () => {
    expect(extractRedirectWriteTargets("echo x > $OUT")).toEqual([]);
    expect(extractRedirectWriteTargets("echo x > `mktemp`")).toEqual([]);
  });

  it("returns multiple targets in a chained command", () => {
    expect(extractRedirectWriteTargets("a > one.txt && b >> two.txt")).toEqual(["one.txt", "two.txt"]);
  });
});

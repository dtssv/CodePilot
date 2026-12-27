// Read-before-write soft gate: overwriting a file whose content is not in the
// model's working knowledge asks first; read files and new files pass; the
// writeBaseline concurrency protection is unaffected.

import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { ToolDef } from "../src/types.js";
import { FileObservationStore } from "@codepilot/workspace/fsObservation.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

function makeTool(name: string, permission: "read" | "write" | "execute"): ToolDef {
  return {
    name,
    description: "",
    inputSchema: z.object({}).passthrough(),
    permission,
    execute: async () => ({ content: "" }),
  };
}

const writeFile = makeTool("write_file", "write");
const editFile = makeTool("edit_file", "write");

let dir: string;
let store: FileObservationStore;
let dropped: Set<string>;
let engine: PermissionEngine;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cp-rbw-"));
  store = new FileObservationStore();
  dropped = new Set();
  engine = new PermissionEngine({ permissionMode: "auto-edit" });
  engine.setUnreadWriteProbe((p) => {
    const abs = resolve(dir, p);
    if (!existsSync(abs)) return false;
    if (dropped.has(abs)) return true;
    return !store.has(abs);
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function seedFile(name = "a.ts"): string {
  const p = join(dir, name);
  writeFileSync(p, "original content\n");
  return p;
}

describe("read-before-write soft gate", () => {
  it("unread built-in file writes fall through auto-edit to the live-disk tool guards", () => {
    const p = seedFile();
    const r = engine.preflightDetailed(writeFile, { path: p, content: "x" });
    expect(r.decision).toBe("allow");
    expect(r.provenance.kind).toBe("mode");
  });

  it("unread built-in file writes still ask in interactive ask mode", () => {
    const p = seedFile();
    const e = new PermissionEngine({ permissionMode: "ask" });
    e.setUnreadWriteProbe((pp) => {
      const abs = resolve(dir, pp);
      if (!existsSync(abs)) return false;
      return !store.has(abs);
    });
    const r = e.preflightDetailed(writeFile, { path: p, content: "x" });
    expect(r.decision).toBe("ask");
    expect(r.provenance.kind).toBe("read-before-write");
  });

  it("observed file does not ask", () => {
    const p = seedFile();
    const st = statSync(p);
    store.observe(p, { mtimeMs: st.mtimeMs, size: st.size });
    const r = engine.preflightDetailed(writeFile, { path: p, content: "x" });
    expect(r.decision).toBe("allow");
  });

  it("compaction-evicted file asks again in ask mode despite the earlier read", () => {
    const p = seedFile();
    const st = statSync(p);
    store.observe(p, { mtimeMs: st.mtimeMs, size: st.size });
    dropped.add(p);
    const e = new PermissionEngine({ permissionMode: "ask" });
    e.setUnreadWriteProbe((pp) => {
      const abs = resolve(dir, pp);
      if (!existsSync(abs)) return false;
      if (dropped.has(abs)) return true;
      return !store.has(abs);
    });
    const r = e.preflightDetailed(writeFile, { path: p, content: "x" });
    expect(r.decision).toBe("ask");
  });

  it("new files (not on disk) never ask", () => {
    const r = engine.preflightDetailed(writeFile, {
      path: join(dir, "new.ts"),
      content: "x",
    });
    expect(r.decision).toBe("allow");
  });

  it("edit_file uses the same live-disk validation path in auto-edit", () => {
    const p = seedFile();
    const r = engine.preflightDetailed(editFile, {
      path: p,
      old_string: "a",
      new_string: "b",
    });
    expect(r.decision).toBe("allow");
  });

  it("compaction-evicted built-in writes still prompt in auto-edit", () => {
    const p = seedFile();
    const e = new PermissionEngine({ permissionMode: "auto-edit" });
    e.setUnreadWriteProbe((pp) => {
      const abs = resolve(dir, pp);
      if (!existsSync(abs)) return false;
      return abs === p ? "evicted" : false;
    });
    const r = e.preflightDetailed(writeFile, { path: p, content: "x" });
    expect(r.decision).toBe("ask");
    expect(r.provenance).toMatchObject({
      kind: "read-before-write",
      detail: "compaction-evicted-write-target",
    });
  });

  it("third-party write tools keep the unread-write prompt even in auto-edit", () => {
    const p = seedFile();
    const pluginWrite = {
      ...makeTool("plugin_write", "write"),
      source: "plugin" as const,
    };
    const r = engine.preflightDetailed(pluginWrite, { path: p, content: "x" });
    expect(r.decision).toBe("ask");
    expect(r.provenance.kind).toBe("read-before-write");
  });

  it("an explicit allow rule vouches for the write ahead of the gate", () => {
    const p = seedFile();
    const e = new PermissionEngine({
      permissionMode: "ask",
      permissions: { allow: [`write_file(${dir}/*)`], ask: [], deny: [] },
    });
    e.setUnreadWriteProbe((pp) => {
      const abs = resolve(dir, pp);
      if (!existsSync(abs)) return false;
      return !store.has(abs);
    });
    expect(e.preflightDetailed(writeFile, { path: p, content: "x" }).decision).toBe("allow");
  });

  it("a session always-allow settles the unread-write ask", () => {
    const p = seedFile();
    const e = new PermissionEngine({ permissionMode: "ask" });
    e.setUnreadWriteProbe((pp) => {
      const abs = resolve(dir, pp);
      if (!existsSync(abs)) return false;
      return !store.has(abs);
    });
    e.addSessionRule(`write_file(${dir}/*)`);
    expect(e.preflightDetailed(writeFile, { path: p, content: "x" }).decision).toBe("allow");
  });

  it("relative paths resolve against the session cwd", () => {
    seedFile();
    const e = new PermissionEngine({ permissionMode: "auto-edit" });
    e.setUnreadWriteProbe((p) => {
      const abs = resolve(dir, p);
      if (!existsSync(abs)) return false;
      return !store.has(abs);
    });
    expect(e.preflightDetailed(writeFile, { path: "a.ts", content: "x" }).decision).toBe("allow");
  });
});

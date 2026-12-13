import { describe, expect, it } from "vitest";

import { runCommand } from "../src/ui/commands.js";

const ctx = { controller: {} as never, cwd: "/tmp" };

describe("/cost, /usage and /tree commands", () => {
  it("parses the cost, usage and tree commands", () => {
    expect(runCommand("/cost", ctx)).toEqual({ kind: "show-cost" });
    expect(runCommand("/usage", ctx)).toEqual({ kind: "show-usage" });
    expect(runCommand("/tree", ctx)).toEqual({ kind: "show-tree" });
    expect(runCommand("/reload", ctx)).toEqual({ kind: "reload" });
    expect(runCommand("/login", ctx)).toEqual({ kind: "login" });
    expect(runCommand("/fork", ctx)).toEqual({ kind: "fork" });
    expect(runCommand("/clone", ctx)).toEqual({ kind: "clone" });
    expect(runCommand("/logout", ctx)).toEqual({ kind: "logout" });
    expect(runCommand("/branch", ctx)).toEqual({ kind: "branch", index: undefined });
    expect(runCommand("/branch 3", ctx)).toEqual({ kind: "branch", index: 3 });
    expect(runCommand("/label", ctx)).toEqual({ kind: "label" });
    expect(runCommand("/label 2 checkpoint", ctx)).toEqual({ kind: "label", index: 2, text: "checkpoint" });
    expect(runCommand("/label 2", ctx)).toEqual({ kind: "label", index: 2 });
    expect(runCommand("/label bookmark here", ctx)).toEqual({ kind: "label", text: "bookmark here" });
  });
});


describe("export command parsing", () => {
  it("accepts the invocation ledger export format", () => {
    expect(runCommand("/export invocations", ctx)).toEqual({
      kind: "export",
      format: "invocations",
      outPath: undefined,
    });
    expect(runCommand("/export invocation-ledger audit.jsonl", ctx)).toEqual({
      kind: "export",
      format: "invocations",
      outPath: "audit.jsonl",
    });
  });
});


describe("invocations command parsing", () => {
  it("accepts diagnostics filters", () => {
    expect(runCommand("/invocations", ctx)).toEqual({ kind: "show-invocations" });
    expect(runCommand("/invocation-ledger", ctx)).toEqual({ kind: "show-invocations" });
    expect(runCommand("/invocations --interrupted write_file", ctx)).toEqual({
      kind: "show-invocations",
      args: "--interrupted write_file",
    });
  });
});


describe("tasks command parsing", () => {
  it("opens the background task center", () => {
    expect(runCommand("/tasks", ctx)).toEqual({ kind: "show-tasks" });
  });
});

describe("bang shell escape parsing", () => {
  it("parses !cmd as shared shell execution", () => {
    expect(runCommand("!ls -la", ctx)).toEqual({
      kind: "user-bash",
      command: "ls -la",
      excludeFromContext: false,
    });
  });

  it("parses !!cmd as local-only execution", () => {
    expect(runCommand("!!git status", ctx)).toEqual({
      kind: "user-bash",
      command: "git status",
      excludeFromContext: true,
    });
  });

  it("shows usage on a bare bang", () => {
    const r = runCommand("!", ctx);
    expect(r.kind).toBe("system");
    const r2 = runCommand("!!", ctx);
    expect(r2.kind).toBe("system");
  });

  it("keeps != expressions out of the bang path", () => {
    const r = runCommand("!= comparison text", ctx);
    expect(r.kind).toBe("submit-prompt");
  });
});


describe("shared command argument grammar", () => {
  it("parses rewind counts and file preservation consistently", () => {
    expect(runCommand("/rewind", ctx)).toEqual({ kind: "rewind", count: 0, files: true });
    expect(runCommand("/rewind 3 --keep-files", ctx)).toEqual({ kind: "rewind", count: 3, files: false });
  });

  it("accepts case-insensitive export formats and the json alias", () => {
    expect(runCommand("/export JSONL report.out", ctx)).toEqual({
      kind: "export",
      format: "jsonl",
      outPath: "report.out",
    });
    expect(runCommand("/export json report.jsonl", ctx)).toEqual({
      kind: "export",
      format: "jsonl",
      outPath: "report.jsonl",
    });
  });
});

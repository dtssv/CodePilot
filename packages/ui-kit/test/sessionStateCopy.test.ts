// Unified user language for session lifecycle states: fork/clone/resume
// notices and background-completion labels are one shared phrasing consumed
// by every client — the same state reads identically everywhere and no
// client leaks raw session ids into user-facing copy.

import { describe, expect, it } from "vitest";
import { forkNoticeCopy, cloneNoticeCopy, resumeNoticeCopy, noticeKindLabel, compactionTitle, compactionAnnotation } from "../src/sessionStateCopy.js";

describe("fork/clone notices", () => {
  it("fork notice is canonical and carries no session id", () => {
    const copy = forkNoticeCopy();
    expect(copy).toBe("Created a new session.");
    expect(copy).not.toMatch(/[0-9a-f]{8}-/);
  });

  it("clone notice is canonical", () => {
    expect(cloneNoticeCopy()).toBe("Cloned — switching to the copy.");
  });
});

describe("resume notices", () => {
  it("picker resume names the workspace, not the session id", () => {
    const copy = resumeNoticeCopy({
      kind: "picked",
      cwd: "/home/user/project",
    });
    expect(copy).toContain("project");
    expect(copy).not.toMatch(/[0-9a-f]{8}-/);
    expect(copy.toLowerCase()).toContain("resumed");
  });

  it("reconnect resume is the same verb family — one vocabulary", () => {
    const copy = resumeNoticeCopy({ kind: "reconnect" });
    expect(copy.toLowerCase()).toContain("resumed");
  });
});

describe("notice kind labels", () => {
  it("covers every background completion kind the engine emits", () => {
    expect(noticeKindLabel("background_subagent_completion")).toBe("Background sub-agent");
    expect(noticeKindLabel("background_job_completion")).toBe("Background job");
    expect(noticeKindLabel("sandbox_escalation_verdict")).toBe("Sandbox permission request");
    expect(noticeKindLabel("session_persist_halted")).toBe("Session log halted");
  });

  it("unknown kinds fall back to the generic label", () => {
    expect(noticeKindLabel("something_new")).toBe("System notice");
  });
});

describe("compaction state copy", () => {
  it("micro-fold is quiet archiving, never the lossy compaction framing", () => {
    expect(compactionTitle({ foldKind: "micro-fold", budgetReset: false })).toBe("Archived large results");
  });

  it("budget reset and summary compaction are distinct canonical titles", () => {
    expect(compactionTitle({ budgetReset: true })).toBe("Context budget reset");
    expect(compactionTitle({ budgetReset: false })).toBe("Context compacted");
  });

  it("annotations come in long and short forms of the same fact — never invented per client", () => {
    expect(compactionAnnotation({ kind: "budget-reset", form: "long" })).toContain("outside this fresh window");
    expect(compactionAnnotation({ kind: "budget-reset", form: "short" })).toBe("fresh window");
    expect(compactionAnnotation({ kind: "hard-trim-fallback", form: "long" })).toContain("cut without a handoff");
    expect(compactionAnnotation({ kind: "hard-trim-fallback", form: "short" })).toBe("hard-trim fallback");
  });
});

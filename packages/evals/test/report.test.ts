// writeEvalReport fallback-arm matrix: persistence layout, defaulting rules,
// and the skip switch are the report contract downstream consumers rely on.

import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { writeEvalReport } from "../src/report.js";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function fixture(overrides: Record<string, unknown> = {}) {
  return {
    taskId: "task-1",
    workspaceDir: "/tmp/ws",
    transcript: [],
    usage: { inputTokens: 5, outputTokens: 3 },
    runnerKind: "mock",
    passed: true,
    assertionErrors: [],
    ...overrides,
  } as never;
}

function tmpRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "eval-report-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("writeEvalReport", () => {
  it("persist:false skips all writes and returns null", async () => {
    const root = tmpRoot();
    const out = await writeEvalReport(fixture(), {
      rootDir: root,
      persist: false,
    });
    expect(out).toBeNull();
    expect(existsSync(join(root, "task-1"))).toBe(false);
  });

  it("writes transcript/usage/meta below a slugified task directory", async () => {
    const root = tmpRoot();
    const out = await writeEvalReport(fixture({ taskId: "task 1/ weird" }), {
      rootDir: root,
    });
    expect(out).toBe(join(root, "task-1-weird"));
    expect(existsSync(join(out!, "transcript.json"))).toBe(true);
    const meta = JSON.parse(readFileSync(join(out!, "meta.json"), "utf8"));
    expect(meta.taskId).toBe("task 1/ weird");
    expect(meta.passed).toBe(true);
  });

  it("missing usage falls back to zero-token counters", async () => {
    const root = tmpRoot();
    const out = await writeEvalReport(fixture({ usage: undefined }), {
      rootDir: root,
    });
    const usage = JSON.parse(readFileSync(join(out!, "usage.json"), "utf8"));
    expect(usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("provided usage is persisted verbatim", async () => {
    const root = tmpRoot();
    const out = await writeEvalReport(fixture(), { rootDir: root });
    const usage = JSON.parse(readFileSync(join(out!, "usage.json"), "utf8"));
    expect(usage).toEqual({ inputTokens: 5, outputTokens: 3 });
  });
});

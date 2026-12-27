import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Event } from "@codepilot/core";
import type { EvalAssertions, EvalFixtureFile, EvalTask } from "../src/plan.js";
import { SessionHostRunner } from "../src/runners/sessionHost.js";
import { assertEvalTask, finalAnswer, writeFiles } from "../src/verify.js";

const task = (assertions: EvalAssertions): EvalTask => ({
  id: "t",
  category: "edit",
  description: "",
  prompts: ["go"],
  fixtures: [],
  assertions,
  reference: [],
});

describe("finalAnswer", () => {
  it("ignores what was said before the last user turn", () => {
    const transcript = [
      { role: "user", content: "a" },
      { role: "assistant", content: "first" },
      { role: "user", content: "b" },
    ] as const;
    expect(finalAnswer(transcript)).toBe("");
    expect(finalAnswer([...transcript, { role: "assistant", content: "second" }])).toBe("second");
  });
});

describe("hidden tests", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "codepilot-verify-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const hidden: EvalFixtureFile = {
    path: "hidden.test.mjs",
    content:
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\n" +
      "import { one } from './one.mjs';\ntest('is one', () => assert.equal(one, 1));",
  };
  const verdict = async (source: string): Promise<string[]> => {
    await writeFiles(dir, [{ path: "one.mjs", content: source }]);
    return assertEvalTask(task({ hiddenTests: [hidden] }), dir, []);
  };

  it("accepts correct code", async () => {
    expect(await verdict("export const one = 1;")).toEqual([]);
  });

  it("names the test that failed", async () => {
    expect((await verdict("export const one = 2;"))[0]).toContain("is one");
  });

  it("rejects code that exits successfully before any test runs", async () => {
    expect(await verdict("export const one = 2; process.exit(0);")).toHaveLength(1);
  });
});

describe("a run the provider broke off", () => {
  const runWith = (request: object) => {
    const events = [
      {
        type: "request",
        startedAt: 0,
        finishedAt: 1,
        durationMs: 1,
        ...request,
      },
      { type: "error", message: "503: upstream down", recoverable: true },
    ] as unknown as Event[];
    const session = {
      turns: { prompt: async () => undefined },
      history: { getEvents: () => events },
      lifecycle: { dispose: async () => undefined },
    };
    return new SessionHostRunner("fake", async () => session as never).run(task({}), "/unused");
  };

  it("cannot be scored", async () => {
    await expect(runWith({ ok: false, failureKind: "transient" })).rejects.toThrow("503: upstream down");
  });

  it("is scored when the agent sent too much", async () => {
    await expect(runWith({ ok: false, failureKind: "context_overflow" })).resolves.toBeDefined();
  });
});

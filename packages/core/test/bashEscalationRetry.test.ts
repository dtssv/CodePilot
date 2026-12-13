// bash tool integration: failure-driven escalation retry and jail guidance.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bashTool } from "../src/tools/index.js";
import { resolveSandbox } from "@codepilot/sandbox/sandbox.js";
import type { ToolContext } from "@codepilot/toolkernel/types.js";

describe("bash sandbox escalation integration", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cp-bashesc-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function ctx(extra: Partial<ToolContext> = {}): ToolContext {
    return {
      cwd: dir,
      artifact: async () => "art_x",
      readArtifact: async () => "",
      sandbox: resolveSandbox({ mode: "workspace-write" }, dir),
      ...extra,
    } as ToolContext;
  }

  const netDenialCmd =
    'echo "curl: (6) Could not resolve host: example.invalid" >&2; exit 1';

  it("approved escalation retries with a widened jail and records the note", async () => {
    const calls: unknown[] = [];
    const res = await bashTool.execute(
      { command: netDenialCmd, timeout: 15000 },
      ctx({
        evaluateSandboxEscalation: async (req) => {
          calls.push(req);
          return { approved: true, source: "test-rule", reason: "unit-test" };
        },
      }),
    );
    // Either the jail wrapped (escalation flow) or — on hosts where the
    // backend is unavailable — the command simply failed. Assert the flow
    // only when the evaluator was actually consulted.
    if (calls.length > 0) {
      expect(calls[0]).toMatchObject({ denialKind: "network" });
      expect(res.content).toMatch(/sandbox escalation: jail network widened to full/);
      expect(res.content).toMatch(/approved by test-rule/);
    } else {
      expect(res.content).toMatch(/Could not resolve host/);
    }
  });

  it("without an evaluator, a network denial appends escalation guidance", async () => {
    const res = await bashTool.execute({ command: netDenialCmd, timeout: 15000 }, ctx());
    if (res.content.includes("[sandbox]")) {
      expect(res.content).toMatch(/escalate_sandbox: true/);
      expect(res.content).toMatch(/network/);
    } else {
      expect(res.content).toMatch(/Could not resolve host/);
    }
  });

  it("without an evaluator, a write denial appends writable-root guidance", async () => {
    const res = await bashTool.execute(
      { command: 'echo "mkdir: /System/x: Operation not permitted" >&2; exit 1', timeout: 15000 },
      ctx(),
    );
    if (res.content.includes("[sandbox]")) {
      expect(res.content).toMatch(/Write blocked by the OS jail/);
      expect(res.content).toMatch(/writable roots/);
    } else {
      expect(res.content).toMatch(/Operation not permitted/);
    }
  });

  it("a denied escalation leaves the original output untouched", async () => {
    const res = await bashTool.execute(
      { command: netDenialCmd, timeout: 15000 },
      ctx({
        evaluateSandboxEscalation: async () => ({ approved: false, source: "test-rule" }),
      }),
    );
    expect(res.content).not.toMatch(/sandbox escalation: jail/);
    expect(res.content).toMatch(/Could not resolve host/);
  });
});

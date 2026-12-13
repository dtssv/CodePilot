// Golden transcript scenarios. Each scenario drives a real Session
// through one orchestration branch of the agent loop; the persisted JSONL is
// compared against a committed golden after normalization. Transcript
// invariants (chain integrity, admission-before-claim, …) assert on every
// run BEFORE normalization — a golden can only ever pin a valid transcript.

import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { Session } from "../src/session/session.js";
import { sessionPath } from "../src/session/session-utils.js";
import { projectStateRoot } from "@codepilot/paths/projectState.js";
import {
  readPersistedEvents,
  textTurn,
  toolCallTurn,
  errorTurn,
  ScriptedChatProvider,
} from "./helpers/sessionTestkit.js";
import { transcriptViolations, formatViolations } from "./helpers/transcriptInvariants.js";
import { compareWithGolden, compareFingerprintsWithGolden } from "./helpers/goldenReplay.js";

describe("golden transcript replay", () => {
  let dir = "";
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    session = undefined;
    if (dir) {
      rmSync(projectStateRoot(dir), { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
      dir = "";
    }
  });

  async function runScenario(
    name: string,
    script: ConstructorParameters<typeof ScriptedChatProvider>[0],
    opts: { prompt?: string; maxTurns?: number } = {},
  ): Promise<void> {
    dir = mkdtempSync(join(tmpdir(), `golden-${name}-`));
    const provider = new ScriptedChatProvider(script);
    // Deterministic session id: each scenario runs in a fresh tmpdir, and a
    // stable id keeps the golden machine-independent without normalization
    // ambiguity inside composite strings (tree parent keys embed it).
    session = new Session(`test_golden_${name}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
        ...(opts.maxTurns !== undefined ? { maxTurns: opts.maxTurns } : {}),
      } as never,
      model: "mock",
      provider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    expect(await session.turns.prompt(opts.prompt ?? "go")).toBe("started");
    // Wait for the run to settle: idle status or no more activity.
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const events = readPersistedEvents(session.id);
      const statuses = events.filter((e) => e.type === "status");
      if (statuses.length > 0 && statuses[statuses.length - 1]!.type === "status") {
        const last = statuses[statuses.length - 1] as { status?: string };
        if (last.status === "idle") break;
      }
    }
    await session.waitForIdle?.().catch(() => undefined);

    const events = readPersistedEvents(session.id);
    expect(events.length).toBeGreaterThan(0);
    // Invariants first: a golden may only pin a structurally valid transcript.
    const violations = transcriptViolations(events);
    expect(formatViolations(violations)).toBe("");
    // Then the semantic comparison.
    const cmp = compareWithGolden(name, events, dir);
    expect(cmp.diff ?? "golden matches").toBe("golden matches");
    // Input-side oracle: what the loop SENT the provider, fingerprinted.
    const fp = compareFingerprintsWithGolden(name, provider.calls, dir);
    expect(fp.diff ?? "golden matches").toBe("golden matches");
    rmSync(sessionPath(session.id), { force: true });
  }

  it("simple text answer, no tools", async () => {
    await runScenario("text-answer", [textTurn("Here is the answer.")]);
  }, 20000);

  it("tool call then final answer", async () => {
    await runScenario("tool-then-answer", [
      toolCallTurn({ type: "tool_use", id: "c1", name: "write_file", input: { path: "out.txt", content: "hello" } }),
      textTurn("Wrote the file."),
    ]);
  }, 20000);

  it("truncation resume ladder: continuation then completion", async () => {
    await runScenario("truncation-resume", [
      // First response cut off by output-token limit.
      [
        { kind: "text_delta", messageId: "m_long", text: "part one " },
        { kind: "done", finishReason: "length" },
      ],
      // Continuation finishes the sentence.
      [
        { kind: "text_delta", messageId: "m_long2", text: "part two" },
        { kind: "done", finishReason: "stop" },
      ],
    ]);
  }, 20000);

  it("provider error mid-run produces an error event, not a crash", async () => {
    await runScenario("provider-error", [errorTurn("upstream exploded")], { maxTurns: 3 });
  }, 20000);

  it("read-only tool round trip preserves the full chain", async () => {
    await runScenario("read-file-chain", [
      toolCallTurn({ type: "tool_use", id: "c1", name: "write_file", input: { path: "a.txt", content: "content-a" } }),
      toolCallTurn({ type: "tool_use", id: "c2", name: "read_file", input: { path: "a.txt" } }),
      textTurn("Verified the file contents."),
    ]);
  }, 20000);

  it("multi-tool batch in one turn keeps every result correlated", async () => {
    await runScenario("multi-tool-batch", [
      [
        { kind: "tool_call", messageId: "m_batch", toolCall: { type: "tool_use", id: "b1", name: "write_file", input: { path: "x.txt", content: "x" } } },
        { kind: "tool_call", messageId: "m_batch", toolCall: { type: "tool_use", id: "b2", name: "write_file", input: { path: "y.txt", content: "y" } } },
        { kind: "done", finishReason: "tool_use" },
      ],
      textTurn("Both files written."),
    ]);
  }, 20000);

  it("turn budget exhaustion winds down instead of spinning forever", async () => {
    // A model that keeps calling tools forever must hit the ceiling. Each
    // turn gets a fresh tool-call id, as a real provider would produce.
    const spin = (n: number) =>
      toolCallTurn({ type: "tool_use", id: `s${n}`, name: "read_file", input: { path: "x" } }, `m_spin${n}`);
    await runScenario("turn-budget", [spin(1), spin(2), spin(3)], { maxTurns: 2 });
  }, 20000);
});

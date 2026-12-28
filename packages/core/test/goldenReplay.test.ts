// Golden transcript scenarios. Each scenario drives a real Session
// through one orchestration branch of the agent loop; the persisted JSONL is
// compared against a committed golden after normalization. Transcript
// invariants (chain integrity, admission-before-claim, …) assert on every
// run BEFORE normalization — a golden can only ever pin a valid transcript.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Event } from "../src/types.js";
import { Session } from "@codepilot/session/session.js";
// Registers how a detached child process is launched.
import "@codepilot/session/sessionFactory.js";
import { sessionPath } from "@codepilot/session/sessionUtils.js";
import { projectStateRoot } from "@codepilot/platform/projectState.js";
import { readPersistedEvents, textTurn, toolCallTurn, errorTurn, hangingTurn, ScriptedChatProvider } from "./helpers/sessionTestkit.js";
import { fakeOpenAi } from "./helpers/fakeOpenAi.js";
import { transcriptViolations, formatViolations } from "./helpers/transcriptInvariants.js";
import { compareWithGolden, compareFingerprintsWithGolden } from "./helpers/goldenReplay.js";
import { rmTree } from "./helpers/rmTree.js";
import { hashVolatileText } from "@codepilot/system-prompt";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

async function firstTurnDone(s: Session): Promise<void> {
  await vi.waitFor(() => expect(s.events.some((e) => e.type === "message" && e.role === "assistant")).toBe(true), { timeout: 30_000 });
  await s.lifecycle.waitUntilIdle();
}

describe("golden transcript replay", () => {
  let dir = "";
  let session: Session | undefined;
  let pinnedEvents: Event[] = [];

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    session = undefined;
    if (dir) {
      rmTree(projectStateRoot(dir));
      rmTree(dir);
      dir = "";
    }
  });

  type Script = ConstructorParameters<typeof ScriptedChatProvider>[0];
  interface ScenarioOptions {
    prompt?: string;
    config?: Record<string, unknown>;
    session?: Partial<ConstructorParameters<typeof Session>[1]>;
    /** Answers every side call: summary, title, checkpoint. */
    auxiliary?: Script[number];
    /** Transcript already on disk when the session opens. */
    seed?: Event[];
    /** Runs alongside the first prompt. Returns the session whose transcript
     * the golden pins, when it is not the first. */
    act?: (session: Session, open: (id: string) => Session) => Promise<Session | undefined>;
  }

  async function runScenario(name: string, script: Script, opts: ScenarioOptions = {}): Promise<void> {
    dir = mkdtempSync(join(tmpdir(), `golden-${name}-`));
    const provider = new ScriptedChatProvider(script, opts.auxiliary);
    // Deterministic session id: each scenario runs in a fresh tmpdir, and a
    // stable id keeps the golden machine-independent without normalization
    // ambiguity inside composite strings (tree parent keys embed it).
    const id = `test_golden_${name}`;
    if (opts.seed) {
      const seeded = opts.seed.map((e, i) => ({
        ...e,
        nodeId: `n${i}`,
        ...(i > 0 ? { treeParent: `n${i - 1}` } : {}),
      }));
      mkdirSync(dirname(sessionPath(id)), { recursive: true });
      writeFileSync(sessionPath(id), `${seeded.map((e) => JSON.stringify(e)).join("\n")}\n`);
    }
    const open = (sessionId: string): Session =>
      new Session(sessionId, {
        cwd: dir,
        config: {
          provider: "openai",
          model: "mock",
          apiKey: "x",
          permissionMode: "yolo",
          sandbox: { mode: "off" },
          autoCompact: false,
          autoMemoryEnabled: false,
          ...opts.config,
        } as never,
        model: "mock",
        provider,
        pluginRuntimes: false,
        ...opts.session,
      });
    session = open(id);
    await session.lifecycle.init();
    // A titled session never asks the model for a title.
    if (opts.prompt) await session.meta.setTitle(name);
    const [admission, acted] = await Promise.all([session.turns.prompt(opts.prompt ?? "go"), opts.act?.(session, open)]);
    expect(admission).toBe("started");
    const pinned = acted ?? session;
    await pinned.lifecycle.waitUntilIdle();

    const events = readPersistedEvents(pinned.id);
    pinnedEvents = events;
    expect(events.length).toBeGreaterThan(0);
    // Invariants first: a golden may only pin a structurally valid transcript.
    // A fork's first node hangs off its parent's file.
    const lineage = pinned === session ? events : [...readPersistedEvents(session.id), ...events];
    expect(formatViolations(transcriptViolations(lineage))).toBe("");
    const cmp = compareWithGolden(name, events, dir);
    expect(cmp.diff ?? "golden matches").toBe("golden matches");
    // Input-side oracle: what the loop SENT the provider, fingerprinted.
    const fp = compareFingerprintsWithGolden(name, provider.calls, dir);
    expect(fp.diff ?? "golden matches").toBe("golden matches");
    if (pinned !== session) await pinned.lifecycle.dispose();
    rmSync(sessionPath(pinned.id), { force: true });
    rmSync(sessionPath(session.id), { force: true });
  }

  it("simple text answer, no tools", async () => {
    await runScenario("text-answer", [textTurn("Here is the answer.")]);
  }, 60_000);

  it("tool call then final answer", async () => {
    await runScenario("tool-then-answer", [
      toolCallTurn({
        type: "tool_use",
        id: "c1",
        name: "write_file",
        input: { path: "out.txt", content: "hello" },
      }),
      textTurn("Wrote the file."),
    ]);
  }, 60_000);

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
  }, 60_000);

  it("provider error mid-run produces an error event, not a crash", async () => {
    await runScenario("provider-error", [errorTurn("upstream exploded")], {
      config: { maxTurns: 3 },
    });
  }, 60_000);

  it("read-only tool round trip preserves the full chain", async () => {
    await runScenario("read-file-chain", [
      toolCallTurn({
        type: "tool_use",
        id: "c1",
        name: "write_file",
        input: { path: "a.txt", content: "content-a" },
      }),
      toolCallTurn({
        type: "tool_use",
        id: "c2",
        name: "read_file",
        input: { path: "a.txt" },
      }),
      textTurn("Verified the file contents."),
    ]);
  }, 60_000);

  it("multi-tool batch in one turn keeps every result correlated", async () => {
    await runScenario("multi-tool-batch", [
      [
        {
          kind: "tool_call",
          messageId: "m_batch",
          toolCall: {
            type: "tool_use",
            id: "b1",
            name: "write_file",
            input: { path: "x.txt", content: "x" },
          },
        },
        {
          kind: "tool_call",
          messageId: "m_batch",
          toolCall: {
            type: "tool_use",
            id: "b2",
            name: "write_file",
            input: { path: "y.txt", content: "y" },
          },
        },
        { kind: "done", finishReason: "tool_use" },
      ],
      textTurn("Both files written."),
    ]);
  }, 60_000);

  it("turn budget exhaustion winds down instead of spinning forever", async () => {
    // A model that keeps calling tools forever must hit the ceiling. Each
    // turn gets a fresh tool-call id, as a real provider would produce.
    const spin = (n: number) =>
      toolCallTurn(
        {
          type: "tool_use",
          id: `s${n}`,
          name: "read_file",
          input: { path: "x" },
        },
        `m_spin${n}`,
      );
    await runScenario("turn-budget", [spin(1), spin(2), spin(3)], {
      config: { maxTurns: 2 },
    });
  }, 60_000);

  it("a stop while text is streaming keeps the text and ends the turn", async () => {
    const hanging = deferred();
    await runScenario("abort-mid-stream", [hangingTurn("half an ans", hanging.resolve)], {
      act: async (s) => {
        await hanging.promise;
        s.lifecycle.cancel();
      },
    });
  }, 60_000);

  it("an interrupting steer replaces the response in flight", async () => {
    const hanging = deferred();
    await runScenario("steer-mid-stream", [hangingTurn("going left", hanging.resolve), textTurn("Went right.")], {
      act: async (s) => {
        await hanging.promise;
        expect(s.turns.steer("go right instead", { interrupt: true })).toBe("steered");
      },
    });
  }, 60_000);

  it("a stream dropped after partial text resumes from that text", async () => {
    await runScenario("stream-interrupted", [
      [
        { kind: "text_delta", messageId: "m_cut", text: "first half, " },
        { kind: "error", message: "socket hang up" },
      ],
      textTurn("second half", "m_rest"),
    ]);
  }, 60_000);

  it("calls left open by a crash are sealed before the next turn", async () => {
    await runScenario("crash-sealed", [textTurn("Picked up after the crash.")], {
      seed: [
        {
          type: "message",
          id: "msg_u",
          role: "user",
          content: [{ type: "text", text: "write it" }],
        },
        {
          type: "message",
          id: "msg_a",
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "call_ran",
              name: "write_file",
              input: { path: "a.txt", content: "a" },
            },
            {
              type: "tool_use",
              id: "call_never",
              name: "read_file",
              input: { path: "a.txt" },
            },
          ],
        },
        {
          type: "tool_call",
          id: "call_ran",
          name: "write_file",
          input: { path: "a.txt", content: "a" },
        },
        {
          type: "tool_call",
          id: "call_never",
          name: "read_file",
          input: { path: "a.txt" },
        },
        { type: "tool_started", toolCallId: "call_ran", name: "write_file" },
      ] as Event[],
      prompt: "continue",
    });
  }, 60_000);

  it("a fork continues from the parent's history", async () => {
    await runScenario("fork-continues", [textTurn("Parent answer."), textTurn("Child answer.")], {
      act: async (s, open) => {
        await firstTurnDone(s);
        const forked = await s.history.fork();
        await (forked as Session).lifecycle.dispose();
        // The prompt names the session, so the golden needs a fixed id.
        const childId = "test_golden_fork-child";
        const child = open(childId);
        const saved = readFileSync(sessionPath(forked.id), "utf8");
        rmSync(sessionPath(forked.id));
        // Renaming the child rewrites session_id inside injection text; the
        // stored hash must follow or the log would fail its own identity check.
        const rewritten = saved
          .replaceAll(forked.id, childId)
          .split("\n")
          .map((line) => {
            if (!line) return line;
            const event = JSON.parse(line) as {
              type?: string;
              text?: string;
              hash?: string;
            };
            if (event.type === "context_injection" && typeof event.text === "string") {
              event.hash = hashVolatileText(event.text);
              return JSON.stringify(event);
            }
            return line;
          })
          .join("\n");
        writeFileSync(sessionPath(childId), rewritten);
        await child.lifecycle.init();
        expect(await child.turns.prompt("and in the fork?")).toBe("started");
        return child;
      },
    });
  }, 60_000);

  it("a manual compaction summarises and the next turn runs on the summary", async () => {
    const sections = ["Goals", "Concepts", "Key files", "Errors", "Done", "Pending", "Current", "Up next", "Critical"];
    const handoff = sections.map((title) => `## ${title}\n- ${title} so far`).join("\n");
    const turns = [1, 2, 3, 4, 5, 6, 7, 8];
    const question = (n: number) => `question ${n} ${"with detail ".repeat(300)}`;
    await runScenario("compaction", [...turns.map((n) => textTurn(`Answer ${n}.`, `m_${n}`)), textTurn("Answer after compaction.")], {
      prompt: question(1),
      auxiliary: textTurn(handoff),
      config: { contextWindow: 16_000, maxTokens: 2_000 },
      act: async (s) => {
        await firstTurnDone(s);
        for (const n of turns.slice(1)) await s.turns.prompt(question(n));
        await s.compaction.compact();
        await s.turns.prompt("next question");
      },
    });
    expect(pinnedEvents).toContainEqual(
      expect.objectContaining({
        type: "compaction",
        summary: expect.stringContaining("- Pending so far"),
      }),
    );
  }, 60_000);

  it("a denied approval reaches the model as a refusal", async () => {
    await runScenario(
      "approval-denied",
      [
        toolCallTurn({
          type: "tool_use",
          id: "d1",
          name: "write_file",
          input: { path: "no.txt", content: "x" },
        }),
        textTurn("Understood, not writing it."),
      ],
      {
        config: { permissionMode: "ask" },
        session: { onPermissionRequest: async () => "deny" },
      },
    );
    expect(existsSync(join(dir, "no.txt"))).toBe(false);
  }, 60_000);

  it("a background sub-agent reports back to an idle parent", async () => {
    const endpoint = await fakeOpenAi([{ tool: "ls", input: { path: "." } }, { text: "Child conclusion." }]);
    try {
      await runScenario(
        "background-subagent",
        [
          toolCallTurn({
            type: "tool_use",
            id: "p1",
            name: "task",
            input: {
              objective: "look into it",
              agent_type: "explore",
              run: "background",
            },
          }),
          textTurn("Delegated."),
          textTurn("Child is done."),
        ],
        {
          prompt: "delegate this",
          config: { baseURL: endpoint.url },
          act: async (s) => {
            const answered = () => JSON.stringify(s.history.getEvents()).includes("Child is done.");
            await vi.waitFor(() => expect(answered()).toBe(true), {
              timeout: 30_000,
            });
          },
        },
      );
    } finally {
      await endpoint.close();
    }
    expect(JSON.stringify(pinnedEvents)).toContain("Child conclusion.");
  }, 30000);
});

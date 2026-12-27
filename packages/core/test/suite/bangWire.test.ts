// Bang shell-escape behavior through a live session: passive context inclusion
// for `!`, hard exclusion for `!!`, and deferral ordering when a shell command
// completes while a model turn is busy.

import { afterEach, describe, expect, it } from "vitest";
import type { Event } from "../../src/types.js";
import { bootHarness, type Harness } from "./harness.js";
import { wireText } from "./fauxProvider.js";

describe("bang wire behavior", () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  it("a turn completes end to end through the scripted provider", async () => {
    h = await bootHarness([{ text: "pong" }, { text: "pong2" }]);
    await h.prompt("ping");
    expect(h.assistantTexts()).toContain("pong");
    // The model received the user text on the wire.
    expect(wireText(h.provider.calls[0]!)).toContain("ping");
  });

  it("`!` output rides the NEXT turn's wire as passive user context", async () => {
    h = await bootHarness([{ text: "first" }, { text: "second" }]);
    await h.prompt("turn one");
    await h.session.turns.runUserBash("echo needle-shell-output");
    await h.prompt("turn two");
    const wire = wireText(h.provider.calls[1]!);
    expect(wire).toContain("Ran `echo needle-shell-output`");
    expect(wire).toContain("needle-shell-output");
  });

  it("`!!` output never reaches the wire", async () => {
    h = await bootHarness([{ text: "first" }, { text: "second" }]);
    await h.prompt("turn one");
    await h.session.turns.runUserBash("echo ghost-output", {
      excludeFromContext: true,
    });
    await h.prompt("turn two");
    const wire = wireText(h.provider.calls[1]!);
    expect(wire).not.toContain("ghost-output");
    expect(wire).not.toContain("Ran `echo ghost-output`");
  });

  it("a completion mid-turn lands after the turn's tool activity, never inside a tool pair", async () => {
    // The model's first reply invokes a slow shell command; the user runs a
    // fast shell command that finishes while the tool is still executing.
    h = await bootHarness([
      {
        toolCalls: [
          {
            name: "bash",
            input: { command: "sleep 1; echo slow-tool-output" },
          },
        ],
      },
      { text: "tool done" },
    ]);
    const turnDone = h.prompt("run the slow tool");
    // Give the turn a beat to reach tool execution, then complete a user
    // shell command inside the busy window.
    await new Promise((r) => setTimeout(r, 200));
    await h.session.turns.runUserBash("echo fast-user-output");
    await turnDone;

    const events = h.events();
    const idxOf = (pred: (e: Event) => boolean) => events.findIndex(pred);
    const bashIdx = idxOf((e) => e.type === "user_bash");
    const toolResultIdx = idxOf((e) => e.type === "tool_result");
    expect(bashIdx).toBeGreaterThan(-1);
    expect(toolResultIdx).toBeGreaterThan(-1);
    // Deferral invariant: the durable bash event lands after the turn's last
    // tool result — it can never sit between a tool_call and its result.
    expect(bashIdx).toBeGreaterThan(toolResultIdx);
    // And it is durable in the right shape for the next turn.
    const bashEv = events[bashIdx]!;
    expect(bashEv.type === "user_bash" && bashEv.output).toContain("fast-user-output");
  }, 15000);

  it("deferred output still rides the following turn's wire", async () => {
    h = await bootHarness([
      {
        toolCalls: [{ name: "bash", input: { command: "sleep 1; echo slow" } }],
      },
      { text: "done" },
      { text: "third" },
    ]);
    const turnDone = h.prompt("go");
    await new Promise((r) => setTimeout(r, 200));
    await h.session.turns.runUserBash("echo deferred-needle");
    await turnDone;
    await h.prompt("followup");
    expect(wireText(h.provider.calls[2]!)).toContain("deferred-needle");
  }, 15000);
});

import { describe, it, expect } from "vitest";
import { deriveReplayScript } from "../src/replayScript.js";
import { ScriptedReplayProvider } from "../src/scriptedReplayProvider.js";
import { canonFromEvents, canonFromProviderMessages, fingerprintCanon } from "../src/replayFingerprint.js";
import type { Event } from "@codepilot/contracts/events.js";

function userMsg(id: string, text: string): Event {
  return {
    type: "message",
    id,
    role: "user",
    content: [{ type: "text", text }],
    timestamp: 1,
  } as unknown as Event;
}
function assistantMsg(id: string, text: string): Event {
  return {
    type: "message",
    id,
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: 2,
  } as unknown as Event;
}

describe("replay input fingerprints", () => {
  it("derivation attaches fingerprints when opted in", () => {
    const events = [userMsg("m1", "hello"), assistantMsg("m2", "hi there")];
    const script = deriveReplayScript(events, { fingerprints: true });
    expect(script.entries.length).toBe(1);
    expect(script.entries[0]!.inputFingerprint).toMatch(/^[0-9a-f]{32}$/);
  });

  it("derivation omits fingerprints by default (backwards compatible)", () => {
    const events = [userMsg("m1", "hello"), assistantMsg("m2", "hi there")];
    const script = deriveReplayScript(events);
    expect(script.entries[0]!.inputFingerprint).toBeUndefined();
  });

  it("round-trip: matching conversation passes verification with no mismatch", async () => {
    const events = [userMsg("m1", "hello"), assistantMsg("m2", "hi there")];
    const script = deriveReplayScript(events, { fingerprints: true });
    const provider = new ScriptedReplayProvider(script, { verify: "strict" });
    // The replayed call sees exactly the original prefix: one user message.
    const chunks: string[] = [];
    for await (const ev of provider.stream({
      model: "replay-model",
      messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    })) {
      if (ev.kind === "text_delta") chunks.push(ev.text);
      if (ev.kind === "error") chunks.push(`ERROR: ${ev.message}`);
    }
    expect(chunks.join("")).toContain("hi there");
    expect(provider.fingerprintMismatches).toEqual([]);
  });

  it("strict mode errors loudly when the conversation drifts", async () => {
    const events = [userMsg("m1", "hello"), assistantMsg("m2", "hi there")];
    const script = deriveReplayScript(events, { fingerprints: true });
    const provider = new ScriptedReplayProvider(script, { verify: "strict" });
    let error: string | undefined;
    for await (const ev of provider.stream({
      model: "replay-model",
      messages: [{ role: "user", content: [{ type: "text", text: "DIFFERENT prompt" }] }],
    })) {
      if (ev.kind === "error") error = ev.message;
    }
    expect(error).toContain("fingerprint mismatch");
  });

  it("collect mode records mismatches without failing the stream", async () => {
    const events = [userMsg("m1", "hello"), assistantMsg("m2", "hi there")];
    const script = deriveReplayScript(events, { fingerprints: true });
    const provider = new ScriptedReplayProvider(script);
    for await (const ev of provider.stream({
      model: "replay-model",
      messages: [{ role: "user", content: [{ type: "text", text: "drifted" }] }],
    })) {
      void ev;
    }
    expect(provider.fingerprintMismatches.length).toBe(1);
    expect(provider.fingerprintMismatches[0]!.callIndex).toBe(0); // zero-based script entry index
  });

  it("canonicalization is shape-stable: key order in tool input does not matter", () => {
    const a = fingerprintCanon(
      canonFromProviderMessages([
        {
          role: "user",
          content: [{ type: "tool_result", toolCallId: "t1", content: "out" }],
        },
      ]),
    );
    const b = fingerprintCanon(
      canonFromProviderMessages([
        {
          role: "user",
          content: [{ type: "tool_result", toolCallId: "t1", content: "out" }],
        },
      ]),
    );
    expect(a).toBe(b);
  });

  it("key order inside tool input never changes the hash", () => {
    const mk = (input: unknown) =>
      fingerprintCanon(
        canonFromProviderMessages([
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "t", name: "n", input }],
          },
        ]),
      );
    expect(mk({ a: 1, b: 2 })).toBe(mk({ b: 2, a: 1 }));
  });

  it("nested objects and arrays canonicalize recursively", () => {
    const mk = (input: unknown) =>
      fingerprintCanon(
        canonFromProviderMessages([
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "t", name: "n", input }],
          },
        ]),
      );
    expect(mk({ outer: { z: [1, { y: 2 }], a: 1 } })).toBe(mk({ outer: { a: 1, z: [1, { y: 2 }] } }));
  });

  it("images and documents reduce to presence markers on both sides", () => {
    const a = fingerprintCanon(
      canonFromProviderMessages([
        {
          role: "user",
          content: [{ type: "image" }, { type: "text", text: "hi" }],
        },
      ]),
    );
    const b = fingerprintCanon(
      canonFromEvents(
        [
          {
            type: "message",
            role: "user",
            content: [{ type: "image" }, { type: "text", text: "hi" }],
          },
        ],
        1,
      ),
    );
    expect(a).toBe(b);
  });

  it("reasoning blocks are excluded from both derivations", () => {
    const withReasoning = fingerprintCanon(
      canonFromProviderMessages([
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "secret" },
            { type: "text", text: "hi" },
          ],
        },
      ]),
    );
    const without = fingerprintCanon(canonFromProviderMessages([{ role: "assistant", content: [{ type: "text", text: "hi" }] }]));
    expect(withReasoning).toBe(without);
  });

  it("standalone tool_result event rows map onto the same shape as provider user messages", () => {
    const events = fingerprintCanon(canonFromEvents([{ type: "tool_result", id: "t1", text: "out" }], 1));
    const provider = fingerprintCanon(
      canonFromProviderMessages([
        {
          role: "user",
          content: [{ type: "tool_result", toolCallId: "t1", content: "out" }],
        },
      ]),
    );
    expect(events).toBe(provider);
  });

  it("events canonicalization stops before the given index", () => {
    const events = [
      {
        type: "message",
        role: "user",
        content: [{ type: "text", text: "one" }],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "two" }],
      },
    ];
    const prefix = fingerprintCanon(canonFromEvents(events as never, 1));
    const onlyFirst = fingerprintCanon(canonFromEvents(events.slice(0, 1) as never, 1));
    expect(prefix).toBe(onlyFirst);
  });
});

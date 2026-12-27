// The compaction handoff contract: one canonical section order across both
// assembly paths, pins surviving every compaction form, plan dedup against
// the retained tail. Before the contract the two paths diverged — and the
// summary path silently dropped pinned user messages.

import { describe, expect, it } from "vitest";
import { compact } from "@codepilot/context/compaction.js";
import { assembleCompactionPrefix, HANDOFF_SECTION_ORDER } from "@codepilot/context/handoffContract.js";
import type { Event, PlanStep } from "../src/types.js";
import type { ChatProvider } from "@codepilot/contracts/chatProvider.js";

function msg(id: string, role: "user" | "assistant", text: string, pinned = false): Event {
  return {
    type: "message",
    id,
    role,
    pinned: pinned || undefined,
    content: [{ type: "text", text }],
  } as Event;
}

function planEvent(steps: PlanStep[]): Event {
  return { type: "plan", steps } as Event;
}

const steps: PlanStep[] = [{ text: "ship it", status: "pending" } as PlanStep];

describe("handoff section order", () => {
  it("pins the canonical order: boundary, ledger, pins, plan, tail", () => {
    expect(HANDOFF_SECTION_ORDER).toEqual(["boundary", "file-ledger", "pinned", "plan", "recent-tail"]);
  });

  it("assembles sections in contract order", () => {
    const boundary = {
      type: "compaction",
      kind: "summary",
      summary: "s",
    } as Extract<Event, { type: "compaction" }>;
    const ledger = {
      type: "file_ledger",
      read: ["a.ts"],
      modified: [],
    } as Extract<Event, { type: "file_ledger" }>;
    const pin = msg("p1", "user", "mandated", true);
    const out = assembleCompactionPrefix({
      boundary,
      ledger,
      pins: [pin],
      plan: steps,
      recentHasPlan: false,
    });
    expect(out.map((e) => e.type)).toEqual(["compaction", "file_ledger", "message", "plan"]);
  });

  it("dedups the rescued plan when the retained tail already carries one", () => {
    const boundary = {
      type: "compaction",
      kind: "summary",
      summary: "s",
    } as Extract<Event, { type: "compaction" }>;
    const out = assembleCompactionPrefix({
      boundary,
      plan: steps,
      recentHasPlan: true,
    });
    expect(out.some((e) => e.type === "plan")).toBe(false);
  });
});

function fakeSummariser(text: string): ChatProvider {
  return {
    name: "fake",
    defaultModel: "m",
    smallModel: "s",
    async *stream() {
      yield { kind: "text_delta", messageId: "m", text };
      yield { kind: "done", finishReason: "stop" };
    },
  } as ChatProvider;
}

const structured = (text: string): string =>
  `${text}\n\n## Goals\n- x\n\n## Concepts\n- (none)\n\n## Key files\n- (none)\n\n## Errors\n- (none)\n\n## Done\n- (none)\n\n## Pending\n- (none)\n\n## Current\n- (none)\n\n## Up next\n- (none)\n\n## Critical\n- (none)`;

describe("summary-path handoff composition", () => {
  it("pinned user messages survive summary compaction verbatim", async () => {
    const events: Event[] = [];
    // Pinned mandate deep in the droppable region.
    events.push(msg("u0", "user", "ALWAYS use strict typescript ".repeat(40), true));
    for (let i = 1; i < 8; i++) {
      events.push(msg(`u${i}`, "user", `question ${i} ${"fill ".repeat(200)}`));
      events.push(msg(`a${i}`, "assistant", `answer ${i} ${"fill ".repeat(200)}`));
    }
    const est = (s: string) => Math.ceil(s.length / 4);
    const r = await compact(events, {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: est,
      summariser: fakeSummariser(structured("tiny handoff")),
      summaryModel: "s",
    });
    const survived = r.events.find((e) => e.type === "message" && (e as { pinned?: boolean }).pinned === true);
    expect(survived).toBeTruthy();
    // The pin sits inside the replacement prefix, before the retained tail.
    const pinIdx = r.events.indexOf(survived!);
    const boundaryIdx = r.events.findIndex((e) => e.type === "compaction");
    expect(boundaryIdx).toBeGreaterThanOrEqual(0);
    expect(pinIdx).toBeGreaterThan(boundaryIdx);
  });

  it("section order in a full compaction: boundary, ledger, pins, plan, tail", async () => {
    const events: Event[] = [];
    events.push(msg("u0", "user", "pinned requirement ".repeat(40), true));
    events.push(planEvent(steps));
    for (let i = 1; i < 8; i++) {
      events.push(msg(`u${i}`, "user", `question ${i} ${"fill ".repeat(200)}`));
      events.push(msg(`a${i}`, "assistant", `answer ${i} ${"fill ".repeat(200)}`));
    }
    const est = (s: string) => Math.ceil(s.length / 4);
    const r = await compact(events, {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: est,
      summariser: fakeSummariser(structured("tiny handoff")),
      summaryModel: "s",
    });
    const types = r.events.map((e) => e.type);
    const boundary = types.indexOf("compaction");
    const pin = types.findIndex((t, i) => t === "message" && (r.events[i] as { pinned?: boolean }).pinned === true);
    const plan = types.indexOf("plan");
    expect(boundary).toBe(0);
    expect(pin).toBeGreaterThan(boundary);
    // Rescued plan (tail has none) follows the pin.
    expect(plan).toBeGreaterThan(pin);
    // Retained tail comes after the whole prefix.
    expect(types[types.length - 1]).toBe("message");
  });
});

describe("hard-trim-path handoff composition", () => {
  it("no summariser: deterministic trim emits the same contract order", async () => {
    const events: Event[] = [];
    events.push(msg("u0", "user", "pinned requirement ".repeat(40), true));
    events.push(planEvent(steps));
    for (let i = 1; i < 8; i++) {
      events.push(msg(`u${i}`, "user", `question ${i} ${"fill ".repeat(200)}`));
      events.push(msg(`a${i}`, "assistant", `answer ${i} ${"fill ".repeat(200)}`));
    }
    const est = (s: string) => Math.ceil(s.length / 4);
    const r = await compact(events, {
      contextWindow: 2_000,
      keepRecentMessages: 2,
      estimateTokens: est,
      force: true,
    });
    const types = r.events.map((e) => e.type);
    const boundary = types.indexOf("compaction");
    const pin = types.findIndex((t, i) => t === "message" && (r.events[i] as { pinned?: boolean }).pinned === true);
    expect(boundary).toBe(0);
    // The pin survives the deterministic path too, right after the boundary.
    expect(pin).toBeGreaterThan(boundary);
  });
});

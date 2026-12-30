import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts/events.js";
import { newCompactionEvents } from "@codepilot/session-store/compactionDiff.js";

const meta = { cwd: "/repo", version: "1.0.0", schemaVersion: 1 } as const;

describe("newCompactionEvents", () => {
  it("skips retained tail events without link ids that are already persisted under stamped metadata", () => {
    const notice: Event = {
      type: "system_notice",
      id: "job_1",
      kind: "background_job_completion",
      text: "done",
      ts: 100,
      ...meta,
    } as Event;
    const persistedNotice: Event = { ...notice, nodeId: "n1", treeParent: undefined, parentId: "m1" } as Event;
    const unstampedNotice: Event = { ...notice } as Event;
    const usage: Event = { type: "usage", usage: { input: 10, output: 2 }, ...meta } as Event;
    const persistedUsage: Event = { ...usage, nodeId: "n2" } as Event;
    const freshUsage: Event = { type: "usage", usage: { input: 11, output: 3 }, ...meta } as Event;
    const freshBoundary: Event = { type: "compaction", kind: "summary", summary: "new", generation: 2 } as Event;
    const tailStart: Event = { type: "message", id: "u1", role: "user", content: [{ type: "text", text: "hi" }], ...meta } as Event;
    const result = newCompactionEvents([persistedNotice, persistedUsage], [freshBoundary, tailStart, unstampedNotice, usage, freshUsage]);
    expect(result).toEqual([freshBoundary, tailStart, freshUsage]);
  });

  it("skips a reused compaction boundary carrying stale metadata from the log", () => {
    const persisted: Event = {
      type: "compaction",
      kind: "summary",
      summary: "old",
      generation: 1,
      keepFrom: 42,
      ts: 10,
      nodeId: "n_old",
      ...meta,
    } as Event;
    const reused: Event = {
      type: "compaction",
      kind: "summary",
      summary: "old",
      generation: 1,
      keepFrom: 42,
      ts: 10,
      nodeId: "n_old",
      ...meta,
    } as Event;
    expect(newCompactionEvents([persisted], [reused])).toEqual([]);
  });

  it("keeps a fresh compaction summary even when its pre-index link id is placeholder", () => {
    const boundary: Event = { type: "compaction", kind: "summary", summary: "fresh", generation: 2 } as Event;
    expect(newCompactionEvents([], [boundary])).toEqual([boundary]);
  });

  it("skips a reused keepFrom-less compaction boundary with identical payload", () => {
    const persisted: Event = { type: "compaction", kind: "summary", summary: "same", generation: 1, ...meta } as Event;
    const reused: Event = { type: "compaction", kind: "summary", summary: "same", generation: 1, ...meta } as Event;
    expect(newCompactionEvents([persisted], [reused])).toEqual([]);
  });

  it("keeps a rescued plan in the synthesized prefix even when an older identical plan is persisted", () => {
    const oldPlan: Event = { type: "plan", steps: [{ id: "s1", title: "do", status: "in_progress" }], ...meta } as Event;
    const boundary: Event = { type: "compaction", kind: "summary", summary: "fresh", generation: 2 } as Event;
    const rescuedPlan: Event = { type: "plan", steps: [{ id: "s1", title: "do", status: "in_progress" }], ...meta } as Event;
    const tailMessage: Event = {
      type: "message",
      id: "m1",
      role: "user",
      content: [{ type: "text", text: "hi" }],
      ...meta,
    } as Event;
    expect(newCompactionEvents([oldPlan], [boundary, rescuedPlan, tailMessage])).toEqual([boundary, rescuedPlan, tailMessage]);
  });

  it("skips a copied retained-tail plan after the tail starts", () => {
    const tailPlan: Event = { type: "plan", steps: [{ id: "s1", title: "do", status: "completed" }], ...meta } as Event;
    const persistedPlan: Event = { ...tailPlan, nodeId: "n1" } as Event;
    const boundary: Event = { type: "compaction", kind: "summary", summary: "fresh", generation: 2 } as Event;
    const tailMessage: Event = {
      type: "message",
      id: "m1",
      role: "user",
      content: [{ type: "text", text: "hi" }],
      ...meta,
    } as Event;
    const copiedTailPlan: Event = { ...tailPlan } as Event;
    expect(newCompactionEvents([persistedPlan], [boundary, tailMessage, copiedTailPlan])).toEqual([boundary, tailMessage]);
  });
});

// Branch-matrix tests for the UI↔core promise bridges: waiter registration,
// resolve/dismiss semantics, stale-id tolerance, and listener unsubscribe.

import { describe, it, expect, vi } from "vitest";
import {
  createGoalBridge,
  createQuestionBridge,
  createPermissionBridge,
} from "../src/ui/controller.js";

const qReq = (id = "q1") => ({
  requestId: id,
  questions: [{ question: "pick", options: [{ label: "a" }] }],
});

const pReq = (id = "p1") => ({
  requestId: id,
  toolName: "bash",
  input: {},
});

describe("createQuestionBridge matrix", () => {
  it("waitAnswers notifies pending listeners and resolve delivers answers", async () => {
    const bridge = createQuestionBridge();
    const seen: unknown[] = [];
    bridge.onPending((r) => seen.push(r));
    const waiting = bridge.waitAnswers(qReq() as never);
    expect(seen).toHaveLength(1);
    bridge.resolve("q1", { a: 1 } as never);
    await expect(waiting).resolves.toEqual({ a: 1 });
  });

  it("resolve with a stale id is a silent no-op", async () => {
    const bridge = createQuestionBridge();
    bridge.resolve("ghost", {} as never);
    const waiting = bridge.waitAnswers(qReq() as never);
    bridge.resolve("ghost", {} as never);
    bridge.resolve("q1", { ok: true } as never);
    await expect(waiting).resolves.toEqual({ ok: true });
  });

  it("dismiss rejects the waiter as answered-elsewhere and notifies dismiss listeners", async () => {
    const bridge = createQuestionBridge();
    const dismissed: string[] = [];
    bridge.onDismiss((id) => dismissed.push(id));
    const waiting = bridge.waitAnswers(qReq() as never);
    waiting.catch(() => {});
    bridge.dismiss("q1");
    await expect(waiting).rejects.toThrow("answered by another client");
    expect(dismissed).toEqual(["q1"]);
  });

  it("dismiss of an unknown id neither throws nor notifies", async () => {
    const bridge = createQuestionBridge();
    const dismissed: string[] = [];
    bridge.onDismiss((id) => dismissed.push(id));
    bridge.dismiss("ghost");
    expect(dismissed).toEqual([]);
  });

  it("unsubscribed pending listeners stop receiving requests", async () => {
    const bridge = createQuestionBridge();
    const seen: unknown[] = [];
    const off = bridge.onPending((r) => seen.push(r));
    off();
    const waiting = bridge.waitAnswers(qReq() as never);
    bridge.resolve("q1", {} as never);
    await waiting;
    expect(seen).toEqual([]);
  });
});

describe("dismissable shared plumbing", () => {
  it("dismiss works with zero dismiss listeners registered", async () => {
    const bridge = createQuestionBridge();
    const waiting = bridge.waitAnswers(qReq() as never);
    waiting.catch(() => {});
    bridge.dismiss("q1");
    await expect(waiting).rejects.toThrow("answered by another client");
  });

  it("unsubscribed dismiss listeners stop receiving notifications", async () => {
    const bridge = createQuestionBridge();
    const dismissed: string[] = [];
    const off = bridge.onDismiss((id) => dismissed.push(id));
    off();
    const waiting = bridge.waitAnswers(qReq() as never);
    waiting.catch(() => {});
    bridge.dismiss("q1");
    await expect(waiting).rejects.toThrow();
    expect(dismissed).toEqual([]);
  });

  it("permission bridge dismiss notifies its dismiss listeners", async () => {
    const bridge = createPermissionBridge();
    const dismissed: string[] = [];
    bridge.onDismiss((id) => dismissed.push(id));
    const waiting = bridge.waitDecision(pReq() as never);
    waiting.catch(() => {});
    bridge.dismiss("p1");
    await expect(waiting).rejects.toThrow("answered by another client");
    expect(dismissed).toEqual(["p1"]);
  });
});

describe("createPermissionBridge matrix", () => {
  it("waitDecision resolves through the matching requestId only", async () => {
    const bridge = createPermissionBridge();
    const w1 = bridge.waitDecision(pReq("p1") as never);
    const w2 = bridge.waitDecision(pReq("p2") as never);
    w1.catch(() => {});
    bridge.resolve("p2", { behavior: "allow" } as never);
    await expect(w2).resolves.toEqual({ behavior: "allow" });
    bridge.dismiss("p1");
    await expect(w1).rejects.toThrow("answered by another client");
  });

  it("resolve with a stale id is a silent no-op", async () => {
    const bridge = createPermissionBridge();
    bridge.resolve("ghost", { behavior: "allow" } as never);
  });
});

describe("createPermissionBridge onPending", () => {
  it("pending listeners are notified on new requests and unsubscribe stops them", async () => {
    const bridge = createPermissionBridge();
    const seen: unknown[] = [];
    const off = bridge.onPending((r) => seen.push(r));
    const w1 = bridge.waitDecision(pReq("p1") as never);
    bridge.resolve("p1", { behavior: "allow" } as never);
    await w1;
    expect(seen).toHaveLength(1);
    off();
    const w2 = bridge.waitDecision(pReq("p2") as never);
    bridge.resolve("p2", { behavior: "allow" } as never);
    await w2;
    expect(seen).toHaveLength(1);
  });
});

describe("createGoalBridge matrix", () => {
  it("request forwards to the subscribed listener and reports true", () => {
    const bridge = createGoalBridge();
    const seen: unknown[] = [];
    bridge.onPending((sid, req) => seen.push([sid, req]));
    expect(bridge.request("s1", { objective: "win" } as never)).toBe(true);
    expect(seen).toEqual([["s1", { objective: "win" }]]);
  });

  it("without a listener the request still reports true (fire-and-forget)", () => {
    const bridge = createGoalBridge();
    expect(bridge.request("s1", { objective: "win" } as never)).toBe(true);
  });

  it("unsubscribed listeners stop receiving requests", () => {
    const bridge = createGoalBridge();
    const seen: unknown[] = [];
    const off = bridge.onPending((sid, req) => seen.push(req));
    off();
    bridge.request("s1", { objective: "x" } as never);
    expect(seen).toEqual([]);
  });
});

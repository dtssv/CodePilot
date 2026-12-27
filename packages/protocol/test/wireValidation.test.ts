// Runtime enforcement of the wire schema registries on both sides:
// invalid responses/events are rejected, valid traffic passes.

import { describe, expect, it } from "vitest";
import { ErrorCode, Peer, RpcError, type RpcTransport } from "../src/rpc.js";
import { installClientWireValidation, installServerWireValidation } from "../src/server/wireValidation.js";
import { EventSchema } from "../src/server/wireSchemaEvents.js";

function transportPair(): { a: RpcTransport; b: RpcTransport; closeAll: () => void } {
  type Q = { lines: string[]; waiting: Array<(l: string | null) => void>; closed: boolean };
  const make = (): Q => ({ lines: [], waiting: [], closed: false });
  const a = make();
  const b = make();
  const push = (q: Q, line: string | null) => {
    if (line === null) {
      q.closed = true;
      for (const w of q.waiting.splice(0)) w(null);
      return;
    }
    const w = q.waiting.shift();
    if (w) w(line);
    else q.lines.push(line);
  };
  const mk = (mine: Q, theirs: Q): RpcTransport => ({
    write(line) {
      push(theirs, line);
    },
    async readLine() {
      const l = mine.lines.shift();
      if (l !== undefined) return l;
      if (mine.closed) return null;
      return new Promise<string | null>((resolve) => mine.waiting.push(resolve));
    },
    close() {
      push(theirs, null);
    },
  });
  return {
    a: mk(a, b),
    b: mk(b, a),
    closeAll: () => {
      push(a, null);
      push(b, null);
    },
  };
}

const validInit = {
  protocolVersion: 1,
  capabilities: { tools: [], providers: [], modes: ["agent"] },
};

describe("server-side runtime schema enforcement", () => {
  it("rejects an invalid handler result with an explicit RPC error", async () => {
    const tp = transportPair();
    const server = new Peer({ transport: tp.a, debug: false });
    const client = new Peer({ transport: tp.b, debug: false });
    installServerWireValidation(server);
    server.onRequest("initialize", () => ({ protocolVersion: 1 }));
    await expect(client.request("initialize", { protocolVersion: 1, clientInfo: { name: "t", version: "0" } })).rejects.toMatchObject({
      code: ErrorCode.InternalError,
      message: expect.stringContaining("invalid result for initialize"),
    });
    tp.closeAll();
  });

  it("valid responses pass through server validation", async () => {
    const tp = transportPair();
    const server = new Peer({ transport: tp.a, debug: false });
    const client = new Peer({ transport: tp.b, debug: false });
    installServerWireValidation(server);
    server.onRequest("initialize", () => validInit);
    const res = await client.request<unknown, typeof validInit>("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "t", version: "0" },
    });
    expect(res.protocolVersion).toBe(1);
    tp.closeAll();
  });

  it("rejects sending an invalid notification explicitly", async () => {
    const tp = transportPair();
    const server = new Peer({ transport: tp.a, debug: false });
    installServerWireValidation(server);
    await expect(server.notify("event", { sessionId: "s1", event: { type: "status" } })).rejects.toMatchObject({
      code: ErrorCode.InvalidParams,
    });
    await expect(server.notify("event", { sessionId: "s1", event: { type: "status", status: "running" } })).resolves.toBeUndefined();
    tp.closeAll();
  });
});

describe("client-side runtime schema enforcement", () => {
  it("rejects an invalid response and accepts a valid one", async () => {
    const tp = transportPair();
    const server = new Peer({ transport: tp.a, debug: false });
    const client = new Peer({ transport: tp.b, debug: false });
    installClientWireValidation(client);
    let bad = true;
    server.onRequest("session/new", () => (bad ? { sessionId: "s1" } : { sessionId: "s1", instanceId: "i1", currentSeq: 0 }));
    await expect(client.request("session/new", {})).rejects.toMatchObject({
      code: ErrorCode.InternalError,
      message: expect.stringContaining("invalid result for session/new"),
    });
    bad = false;
    await expect(client.request("session/new", {})).resolves.toMatchObject({ sessionId: "s1", currentSeq: 0 });
    tp.closeAll();
  });

  it("drops invalid events fail-soft and delivers valid events", async () => {
    const tp = transportPair();
    const server = new Peer({ transport: tp.a, debug: false });
    const client = new Peer({ transport: tp.b, debug: false });
    installClientWireValidation(client);
    const seen: unknown[] = [];
    client.onNotification("event", (p) => seen.push(p));
    await server.notify("event", { sessionId: "s1", event: { type: "status" } });
    await server.notify("event", { sessionId: "s1", event: { type: "not_a_real_event" } });
    await server.notify("event", { sessionId: "s1", event: { type: "status", status: "running" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toEqual([{ sessionId: "s1", event: { type: "status", status: "running" } }]);
    tp.closeAll();
  });

  it("validates reverse-request permission provenance and sandbox escalation scope inbound", async () => {
    const tp = transportPair();
    const server = new Peer({ transport: tp.a, debug: false });
    const client = new Peer({ transport: tp.b, debug: false });
    installClientWireValidation(client);
    let seen: Record<string, unknown> | undefined;
    client.onRequest("permission/request", (p: { requestId: string; provenance?: unknown; sandboxEscalationScope?: unknown }) => {
      seen = p as Record<string, unknown>;
      return { decision: "deny" };
    });
    const scope = { denialKind: "network", target: "api.example.com", network: true, hosts: ["api.example.com"] };
    const provenance = { kind: "ask-rule", detail: "bash:*", subject: "bash", ruleScope: "project" };
    const res = await server.request("permission/request", {
      sessionId: "s1",
      requestId: "r1",
      toolName: "bash",
      input: {},
      reason: "needs approval",
      sandboxEscalation: true,
      sandboxEscalationScope: scope,
      provenance,
    });
    expect(res).toEqual({ decision: "deny" });
    expect(seen).toMatchObject({ sandboxEscalationScope: scope, provenance });
    await expect(
      server.request("permission/request", {
        sessionId: "s1",
        requestId: "r2",
        toolName: "bash",
        input: {},
        reason: "bad provenance",
        provenance: { kind: "not-a-cause" },
      }),
    ).rejects.toMatchObject({ code: ErrorCode.InvalidParams });
    tp.closeAll();
  });
});

describe("event schema coverage", () => {
  it("accepts representative payloads across event categories", () => {
    const validEvents = [
      { type: "message", id: "m1", role: "assistant", content: [{ type: "text", text: "hi" }] },
      {
        type: "tool_result",
        toolCallId: "t1",
        name: "bash",
        content: "ok",
        error: { code: "permission_denied", retryable: false, origin: "permission" },
      },
      {
        type: "permission_decision",
        invocationId: "i1",
        tool: "bash",
        decision: "allow",
        source: "rule",
        scope: "once",
        policyVersion: 1,
      },
      {
        type: "compaction",
        summary: "compacted",
        kind: "summary",
        rungs: [{ rung: "summarize", fired: true, reason: "pressure", tokensBefore: 10, tokensAfter: 5 }],
      },
      {
        type: "request_input",
        inputFingerprint: "f",
        wireMessagesHash: "w",
        baseMessagesHash: "b",
        controlsHash: "c",
        contextTransform: "absent",
        runtimeContext: "absent",
        trailingUser: "absent",
        nativePrefixState: "absent",
        providerOnlyTrailingCount: 0,
        messageCount: 1,
        toolCount: 0,
        systemPromptBlockCount: 1,
      },
      {
        type: "subagent",
        parentToolCallId: "t1",
        index: 0,
        objective: "explore",
        state: "running",
        event: { type: "status", status: "running" },
      },
      { type: "usage", usage: { input: 10, output: 5, costUSD: 0.01 } },
      { type: "team_message", from: "a", to: "b", content: "done", timestamp: 1 },
      {
        type: "interrupted_run",
        sessionId: "s1",
        sealedToolCalls: 0,
        claim: { executionId: "e", turn: 1, model: "m", startedAt: 1 },
      },
      { type: "followup", action: "queued", items: [{ id: "f1", text: "next", queuedAt: 1 }] },
    ];
    for (const event of validEvents) {
      const parsed = EventSchema.safeParse(event);
      expect(parsed.success, `${event.type}: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`).toBe(true);
    }
  });

  it("rejects missing required fields and wrong field types", () => {
    expect(EventSchema.safeParse({ type: "status" }).success).toBe(false);
    expect(EventSchema.safeParse({ type: "message", id: "m1", role: "user", content: "not-an-array" }).success).toBe(false);
    expect(EventSchema.safeParse({ type: "usage", usage: { input: "many", output: 2 } }).success).toBe(false);
    expect(EventSchema.safeParse({ type: "subagent", parentToolCallId: "t1", index: 0, objective: "x", event: { type: "nope" } }).success).toBe(false);
    expect(EventSchema.safeParse({ type: "not_a_real_event" }).success).toBe(false);
  });
});

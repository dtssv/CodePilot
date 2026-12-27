// Reconnect cursor: the shared relay stamps a monotonic per-session seq on
// every event, fans it out to all holders, and `eventsSince` replays exactly
// what a disconnected client missed — or refuses with reset when the cursor
// fell off the bounded backlog.

import { describe, expect, it, vi } from "vitest";
import type { ServerContext } from "../src/server/context.js";
import { eventsSince, liveSessions, registerSession } from "../src/server/liveSessions.js";

type Listener = (e: { type: string; [k: string]: unknown }) => void;

function fakeSession() {
  const listeners = new Set<Listener>();
  return {
    id: "s-cursor",
    subscribe(l: Listener) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    emit(e: { type: string; [k: string]: unknown }) {
      for (const l of listeners) l(e);
    },
  };
}

function fakeCtx(): ServerContext {
  return {
    peer: { notify: vi.fn(async () => {}) },
    sessions: new Map(),
    sessionSubs: new Map(),
  } as unknown as ServerContext;
}

function notifiedSeqs(ctx: ServerContext): number[] {
  const calls = (ctx.peer.notify as ReturnType<typeof vi.fn>).mock.calls;
  return calls
    .filter((c) => c[0] === "event")
    .map((c) => (c[1] as { seq?: number }).seq)
    .filter((n): n is number => typeof n === "number");
}

describe("session reconnect cursor", () => {
  it("stamps monotonic seqs and fans one stream out to every holder", () => {
    liveSessions.delete("s-cursor");
    const session = fakeSession();
    const a = fakeCtx();
    const b = fakeCtx();
    registerSession(a, session as never);
    liveSessions.get("s-cursor")!.holders.add(b);

    session.emit({ type: "status", status: "busy" });
    session.emit({ type: "status", status: "idle" });

    expect(notifiedSeqs(a)).toEqual([1, 2]);
    expect(notifiedSeqs(b)).toEqual([1, 2]);
    liveSessions.delete("s-cursor");
  });

  it("replays exactly the events a reconnecting client missed", () => {
    liveSessions.delete("s-cursor");
    const session = fakeSession();
    const ctx = fakeCtx();
    registerSession(ctx, session as never);
    for (let i = 0; i < 3; i++) session.emit({ type: "status", status: "busy" });

    const r = eventsSince("s-cursor", 1);
    expect(r.reset).toBe(false);
    expect(r.currentSeq).toBe(3);
    expect(r.events.map((e) => e.seq)).toEqual([2, 3]);
    expect(r.instanceId).toBe(liveSessions.get("s-cursor")!.instanceId);
    liveSessions.delete("s-cursor");
  });

  it("an instance mismatch answers reset so the client snapshots before catching up", () => {
    liveSessions.delete("s-cursor");
    const session = fakeSession();
    registerSession(fakeCtx(), session as never);
    session.emit({ type: "status", status: "busy" });
    const live = liveSessions.get("s-cursor")!;
    const r = eventsSince("s-cursor", 0, "stale-instance");
    expect(r.reset).toBe(true);
    expect(r.events).toEqual([]);
    expect(r.instanceId).toBe(live.instanceId);
    const ok = eventsSince("s-cursor", 0, live.instanceId);
    expect(ok.reset).toBe(false);
    expect(ok.events.map((e) => e.seq)).toEqual([1]);
    liveSessions.delete("s-cursor");
  });

  it("a cursor at the tip is covered even with an empty backlog window", () => {
    liveSessions.delete("s-cursor");
    const session = fakeSession();
    registerSession(fakeCtx(), session as never);
    session.emit({ type: "status", status: "idle" });
    const r = eventsSince("s-cursor", 1);
    expect(r.reset).toBe(false);
    expect(r.events).toEqual([]);
    liveSessions.delete("s-cursor");
  });

  it("a stale cursor that fell off the backlog answers reset, never a silent gap", () => {
    liveSessions.delete("s-cursor");
    const session = fakeSession();
    registerSession(fakeCtx(), session as never);
    for (let i = 0; i < 2100; i++) session.emit({ type: "status", status: "busy" });

    const r = eventsSince("s-cursor", 1);
    expect(r.reset).toBe(true);
    // A mid-window cursor still resolves without reset.
    const cur = eventsSince("s-cursor", r.currentSeq - 100);
    expect(cur.reset).toBe(false);
    expect(cur.events.length).toBe(100);
    liveSessions.delete("s-cursor");
  });

  it("an unknown session answers reset", () => {
    expect(eventsSince("no-such", 0).reset).toBe(true);
  });
});

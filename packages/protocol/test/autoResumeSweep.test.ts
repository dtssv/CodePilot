// Boot auto-resume orchestration: gate composition, holder-less registration
// lifecycle, and the notice/mode-restore wiring.
//
// These tests use structural fakes for the session surface — the real
// continuation machinery (seal → checkpoint → resume) is covered in core.
// What is pinned here is the ORCHESTRATION contract: who gets registered,
// what evidence is emitted, which posture the resumed turn runs under, and
// how holder-less entries are reaped.

import { afterEach, describe, expect, it, vi } from "vitest";

import { autoResumeOnSealed, type AutoResumableSession } from "../src/server/autoResumeSweep.js";
import { dropUnattendedSession, liveSessions, registerUnattendedSession } from "../src/server/liveSessions.js";

type FakeSession = AutoResumableSession & {
  subscribe(cb: (e: { type: string; status?: string }) => void): () => void;
  lifecycle: AutoResumableSession["lifecycle"] & { dispose(): Promise<void> };
  emitted: Array<{ id: string; kind: string; text: string }>;
  setModes: string[];
  fire(event: { type: string; status?: string }): void;
  disposed(): boolean;
};

function fakeSession(overrides?: {
  mode?: "ask" | "auto" | "yolo" | "dont-ask" | "auto-edit";
  events?: Array<{ type: string; mode?: string }>;
  canResume?: boolean;
  resumeOutcome?: "started" | "queued" | "noop";
  id?: string;
}): FakeSession {
  const listeners = new Set<(e: { type: string; status?: string }) => void>();
  let disposed = false;
  const emitted: Array<{ id: string; kind: string; text: string }> = [];
  const setModes: string[] = [];
  const mode = overrides?.mode ?? "yolo";
  const fake: FakeSession = {
    id: overrides?.id ?? `fake-${Math.random().toString(36).slice(2, 10)}`,
    emitted,
    setModes,
    history: {
      getEvents: () => overrides?.events ?? [],
    },
    permissions: {
      getPermissionMode: () => mode,
      setPermissionMode: (m) => {
        setModes.push(m);
        return m;
      },
    },
    lifecycle: {
      canResumeInterrupted: () => overrides?.canResume ?? true,
      resumeInterrupted: vi.fn(async () => overrides?.resumeOutcome ?? "started") as () => Promise<"started" | "queued" | "noop">,
      dispose: async () => {
        disposed = true;
      },
    },
    emitSystemNotice: (input) => {
      emitted.push(input);
    },
    subscribe: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    fire: (event) => {
      for (const cb of listeners) cb(event);
    },
    disposed: () => disposed,
  };
  return fake;
}

function sweepEntry(session: FakeSession, recovery?: { restartLimited?: boolean }) {
  return {
    session,
    id: session.id,
    recovery: {
      sessionId: session.id,
      sealedToolCalls: 0,
      ...(recovery?.restartLimited ? { restartLimited: true } : {}),
    } as never,
  };
}

afterEach(() => {
  // The registry is process-wide module state — never leak entries across tests.
  for (const [id, entry] of [...liveSessions]) {
    if (entry.relay) entry.relay();
    liveSessions.delete(id);
  }
});

describe("autoResumeOnSealed", () => {
  it("admits a zero-human-mode session: registered, noticed, resumed, kept", async () => {
    const session = fakeSession({ mode: "yolo" });
    const onSealed = autoResumeOnSealed({ log: () => {} });
    const outcome = await onSealed(sweepEntry(session));

    expect(outcome).toBe("keep");
    expect(liveSessions.has(session.id)).toBe(true);
    expect(liveSessions.get(session.id)?.unattended).toBe(true);
    expect(liveSessions.get(session.id)?.holders.size).toBe(0);
    expect(session.emitted).toHaveLength(1);
    expect(session.emitted[0]!.kind).toBe("auto_resume");
    expect(session.emitted[0]!.text).toContain("server restarted");
    expect(session.lifecycle.resumeInterrupted).toHaveBeenCalledOnce();
  });

  it("refuses ask-mode sessions — no registration, no notice, no resume", async () => {
    const lines: string[] = [];
    const session = fakeSession({ mode: "ask" });
    const onSealed = autoResumeOnSealed({ log: (l) => lines.push(l) });
    const outcome = await onSealed(sweepEntry(session));

    expect(outcome).toBeUndefined();
    expect(liveSessions.has(session.id)).toBe(false);
    expect(session.emitted).toHaveLength(0);
    expect(session.lifecycle.resumeInterrupted).not.toHaveBeenCalled();
    expect(lines.some((l) => l.includes("mode-needs-human"))).toBe(true);
  });

  it("refuses crash-looping sessions even in yolo", async () => {
    const session = fakeSession({ mode: "yolo" });
    const onSealed = autoResumeOnSealed({ log: () => {} });
    const outcome = await onSealed(sweepEntry(session, { restartLimited: true }));
    expect(outcome).toBeUndefined();
    expect(liveSessions.has(session.id)).toBe(false);
  });

  it("skips sessions with nothing resumable before touching the gate", async () => {
    const session = fakeSession({ mode: "yolo", canResume: false });
    const onSealed = autoResumeOnSealed({ log: () => {} });
    const outcome = await onSealed(sweepEntry(session));
    expect(outcome).toBeUndefined();
    expect(session.emitted).toHaveLength(0);
  });

  it("restores the crash-time posture when a live switch diverged from the reload default", async () => {
    // Config default ask (reload posture), but the user had live-switched to
    // yolo before the crash — the persisted events are the evidence.
    const session = fakeSession({
      mode: "ask",
      events: [{ type: "permission_mode", mode: "yolo" }],
    });
    const onSealed = autoResumeOnSealed({ log: () => {} });
    const outcome = await onSealed(sweepEntry(session));

    expect(outcome).toBe("keep");
    expect(session.setModes).toEqual(["yolo"]);
  });

  it("a live tightening to ask is respected even though the reload default was yolo", async () => {
    const session = fakeSession({
      mode: "yolo",
      events: [{ type: "permission_mode", mode: "ask" }],
    });
    const onSealed = autoResumeOnSealed({ log: () => {} });
    const outcome = await onSealed(sweepEntry(session));
    expect(outcome).toBeUndefined();
    expect(liveSessions.has(session.id)).toBe(false);
  });

  it("a noop continuation drops the registration — no idle event will ever reap it", async () => {
    const session = fakeSession({ mode: "yolo", resumeOutcome: "noop" });
    const onSealed = autoResumeOnSealed({ log: () => {} });
    const outcome = await onSealed(sweepEntry(session));
    // Ownership was transferred (the sweep must not dispose), and the
    // fire-and-forget chain reaps the holder-less entry once the noop
    // resolves — the end state is what matters, the intermediate is racy.
    expect(outcome).toBe("keep");
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(liveSessions.has(session.id)).toBe(false);
  });
});

describe("registerUnattendedSession lifecycle", () => {
  it("reaps the entry when the run settles idle with no holders", async () => {
    const session = fakeSession({ mode: "yolo" });
    registerUnattendedSession(session as never);
    expect(liveSessions.has(session.id)).toBe(true);

    session.fire({ type: "status", status: "running" });
    expect(liveSessions.has(session.id)).toBe(true);
    session.fire({ type: "status", status: "idle" });
    expect(liveSessions.has(session.id)).toBe(false);
    expect(session.disposed()).toBe(true);
  });

  it("dropUnattendedSession is a no-op for missing or foreign entries", () => {
    expect(() => dropUnattendedSession("never-registered")).not.toThrow();
    const session = fakeSession({ mode: "yolo" });
    registerUnattendedSession(session as never);
    dropUnattendedSession(session.id);
    expect(liveSessions.has(session.id)).toBe(false);
  });

  it("a second registration of the same session is ignored — single copy", () => {
    const session = fakeSession({ mode: "yolo" });
    registerUnattendedSession(session as never);
    const first = liveSessions.get(session.id);
    registerUnattendedSession(session as never);
    expect(liveSessions.get(session.id)).toBe(first);
  });
});

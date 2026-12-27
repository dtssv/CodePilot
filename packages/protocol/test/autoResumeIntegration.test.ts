// Full-chain integration: a crash-suspended transcript on disk → the real
// boot sweep seals it → the real orchestration admits it → the continuation
// turn actually runs against a mock provider → the transcript carries the
// durable evidence → the holder-less registration reaps itself at idle.
//
// This is the end-to-end proof of the feature's causal chain; unit tests of
// the pieces cannot show that a REAL session object survives the handoff.

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { recoverSuspendedSessions, SESSIONS_DIR } from "@codepilot/core";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { autoResumeOnSealed } from "../src/server/autoResumeSweep.js";
import { liveSessions } from "../src/server/liveSessions.js";

// Test ids carry no ISO date prefix, so transcripts always resolve to the flat layout.
function transcriptPath(id: string): string {
  return join(SESSIONS_DIR, `${id}.jsonl`);
}

interface SeedEvent {
  type: string;
  [k: string]: unknown;
}

function seedCrashedSession(id: string, events: SeedEvent[]): void {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  writeFileSync(transcriptPath(id), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");
}

function readPersisted(id: string): SeedEvent[] {
  return readFileSync(transcriptPath(id), "utf-8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as SeedEvent);
}

function cleanup(id: string): void {
  const dir = SESSIONS_DIR;
  for (const suffix of ["jsonl", "title", "cwd", "state", "history.md", "inbox", "inbox.lock"]) {
    const p = join(dir, `${id}.${suffix}`);
    if (existsSync(p)) rmSync(p, { force: true });
  }
}

describe("boot auto-resume integration", () => {
  const ids: string[] = [];

  afterEach(async () => {
    // Reaped entries self-dispose; anything left is dropped defensively.
    for (const [id, entry] of [...liveSessions]) {
      if (entry.relay) entry.relay();
      liveSessions.delete(id);
      await entry.session.lifecycle.dispose().catch(() => undefined);
    }
    for (const id of ids) cleanup(id);
    ids.length = 0;
  });

  it("seal → admit → continuation turn runs → evidence persisted → self-reaped", async () => {
    const stamp = Date.now();
    const id = `autoresume_${stamp}`;
    ids.push(id);

    let streamCalls = 0;
    const mockProvider: ChatProvider = {
      name: "mock",
      defaultModel: "mock-model",
      smallModel: "mock-model",
      async *stream(): AsyncIterable<StreamEvent> {
        streamCalls += 1;
        yield { kind: "done", finishReason: "stop" };
      },
    };

    // A crashed run: user prompt, live-switched yolo posture, running claim.
    seedCrashedSession(id, [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "go" }],
      },
      { type: "permission_mode", mode: "yolo" },
      {
        type: "status",
        status: "running",
        claim: {
          executionId: "exec_crash",
          turn: 1,
          model: "mock-model",
          fingerprint: "2:u1",
          startedAt: stamp,
        },
      },
    ]);

    const summary = await recoverSuspendedSessions({
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        sandbox: { mode: "off" },
        autoCompact: false,
        maxRetries: 0,
        stopVerify: "off",
      } as never,
      provider: mockProvider,
      onSealed: autoResumeOnSealed({ log: () => {} }),
    });

    // The sweep sealed and reported the session.
    expect(summary.recovered.some((r) => r.id === id)).toBe(true);
    // The continuation was admitted: the entry went live holder-less.
    expect(liveSessions.has(id)).toBe(true);

    // Wait for the fire-and-forget continuation turn to run and settle.
    const deadline = Date.now() + 15_000;
    while (streamCalls === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(streamCalls).toBeGreaterThan(0);

    // The transcript carries the durable evidence chain: seal, the fixed-copy
    // notice, and the continuation's own lifecycle statuses.
    const deadline2 = Date.now() + 15_000;
    for (;;) {
      const events = readPersisted(id);
      const notice = events.find((e) => e.type === "system_notice" && e.kind === "auto_resume");
      const statuses = events.filter((e) => e.type === "status").map((e) => e.status);
      if (notice && statuses.lastIndexOf("idle") > statuses.indexOf("running")) break;
      if (Date.now() > deadline2) {
        expect(notice, "auto_resume notice persisted").toBeDefined();
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const events = readPersisted(id);
    const notice = events.find((e) => e.type === "system_notice" && e.kind === "auto_resume");
    expect(notice).toBeDefined();
    expect(String(notice!.text)).toContain("server restarted");

    // The holder-less entry reaps itself once the run settles idle.
    const deadline3 = Date.now() + 15_000;
    while (liveSessions.has(id) && Date.now() < deadline3) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(liveSessions.has(id)).toBe(false);
  }, 60_000);
});

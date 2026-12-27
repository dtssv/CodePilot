// session/reload: pass-through to the live session and busy-refusal surfacing.

import { afterEach, describe, expect, it } from "vitest";
import { handleSessionReload } from "../src/server/handlers/session.js";
import { liveSessions } from "../src/server/liveSessions.js";
import type { ServerContext } from "../src/server/context.js";

describe("session reload RPC", () => {
  const ctx = {
    initialized: true,
    sessions: new Map(),
  } as unknown as ServerContext;

  afterEach(() => {
    liveSessions.delete("stub-live");
  });

  function stub(reloadImpl: () => Promise<unknown>) {
    return { id: "stub", lifecycle: { reload: reloadImpl } } as never;
  }

  it("forwards the reload report from the live session", async () => {
    const report = {
      skills: 3,
      agents: 1,
      mcpStarted: ["a"],
      mcpStopped: [],
      mcpRestarted: [],
      runtimeNote: "reloaded",
    };
    liveSessions.set("stub-live", {
      session: stub(async () => report),
      holders: new Set(),
      prompts: new Map(),
    } as never);
    const res = await handleSessionReload(ctx, { sessionId: "stub-live" });
    expect(res).toEqual(report);
    // The wire shape is plain JSON.
    expect(() => JSON.stringify(res)).not.toThrow();
  });

  it("busy refusal propagates as an error", async () => {
    liveSessions.set("stub-live", {
      session: stub(async () => {
        throw new Error("wait for the current turn to finish before reloading");
      }),
      holders: new Set(),
      prompts: new Map(),
    } as never);
    await expect(handleSessionReload(ctx, { sessionId: "stub-live" })).rejects.toThrow(/wait for the current turn/);
  });

  it("unknown sessions are rejected", async () => {
    await expect(handleSessionReload(ctx, { sessionId: "nope" })).rejects.toThrow(/session not found/);
  });
});

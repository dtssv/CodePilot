// Regression test: a queue-lane prompt onto an idle session deadlocked
// waitUntilIdle — the idle-status event fires before finalization clears the
// turn controller, and the consume-path settlement emits no event, so the
// waiter's last re-check saw busy and no further event ever came.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Session } from "../src/session/session.js";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";

const instantProvider: ChatProvider = {
  name: "mock",
  defaultModel: "mock",
  smallModel: "mock",
  async *stream(): AsyncIterable<StreamEvent> {
    yield { kind: "text_delta", messageId: "m", text: "ok" };
    yield { kind: "done", finishReason: "stop" };
  },
};

describe("queue-lane drain onto an idle session", () => {
  let dir: string;
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("waitUntilIdle resolves after the drained turn completes", async () => {
    dir = mkdtempSync(join(tmpdir(), "qdrain-"));
    session = new Session(`test_qdrain_${Date.now()}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
      } as never,
      provider: instantProvider,
    } as never);
    const delivery = await session.turns.prompt("queued work", undefined, undefined, { delivery: "queue" });
    expect(delivery).toBe("queued");
    const outcome = await Promise.race([
      session.lifecycle.waitUntilIdle().then(() => "idle" as const),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5000)),
    ]);
    expect(outcome).toBe("idle");
  }, 10000);
});

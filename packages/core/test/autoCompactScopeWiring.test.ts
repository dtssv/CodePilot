// End-to-end wiring proof: a per-model autoCompactScope capability flows from
// config through capability resolution into the compaction trigger geometry
// the session actually reports — not just the geometry function in isolation.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../src/session/session.js";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";

function textProvider(reply: string): ChatProvider {
  return {
    name: "mock",
    defaultModel: "mock",
    smallModel: "mock",
    async *stream(): AsyncIterable<StreamEvent> {
      yield { kind: "text_delta", messageId: "m1", text: reply };
      yield { kind: "usage", usage: { input: 1234, output: 56 } };
      yield { kind: "done", finishReason: "stop" };
    },
  };
}

describe("autoCompactScope capability wiring", () => {
  let dir: string;
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    session = undefined;
  });

  async function makeSession(modelCapabilities?: Record<string, unknown>): Promise<Session> {
    dir = mkdtempSync(join(tmpdir(), "ctxscope-"));
    const s = new Session(`test_scope_${Date.now()}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        maxRetries: 0,
        retryAbortOnDelayMs: 1,
        contextWindow: 200_000,
        ...(modelCapabilities
          ? { providers: { openai: { modelCapabilities } } }
          : {}),
      } as never,
      model: "mock-model",
      provider: textProvider("hello there"),
      pluginRuntimes: false,
    });
    await s.lifecycle.init();
    return s;
  }

  it("a declared triggerTokens lowers the reported compaction trigger", async () => {
    session = await makeSession({
      "mock-model": {
        contextWindow: 200_000,
        autoCompactScope: { triggerTokens: 50_000 },
      },
    });
    const r = await session.compaction.contextReport();
    expect(r.triggerThreshold).toBe(50_000);
  });

  it("without a declaration the fraction-derived trigger stands", async () => {
    session = await makeSession();
    const r = await session.compaction.contextReport();
    // 200k window; the unknown model's max-output fallback (32k) reserves
    // output, so hardUsable = 168_000 binds before the 0.92 fraction trigger
    // (184k) — the usable clamp is the pre-existing geometry.
    expect(r.triggerThreshold).toBe(200_000 - 32_000);
  });
});

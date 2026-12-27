// Session environment introspection: the single composition both the wire
// handler and in-process clients render — model/provider in effect,
// display-safe search backend projection, resolved permission profile.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../src/session.js";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";

function textProvider(): ChatProvider {
  return {
    name: "mock",
    defaultModel: "mock",
    smallModel: "mock",
    async *stream(): AsyncIterable<StreamEvent> {
      yield { kind: "text_delta", messageId: "m1", text: "hi" };
      yield { kind: "usage", usage: { input: 10, output: 5 } };
      yield { kind: "done", finishReason: "stop" };
    },
  };
}

describe("session introspection environment", () => {
  let dir: string;
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    session = undefined;
  });

  async function makeSession(webSearch?: unknown): Promise<Session> {
    dir = mkdtempSync(join(tmpdir(), "envtest-"));
    const s = new Session(`test_env_${Date.now()}`, {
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
        ...(webSearch ? { webSearch } : {}),
      } as never,
      model: "mock-model",
      provider: textProvider(),
      pluginRuntimes: false,
    });
    await s.lifecycle.init();
    return s;
  }

  it("composes model, provider, search backend and profile in one answer", async () => {
    session = await makeSession();
    const env = session.introspection.getEnvironment();
    expect(env.model).toBe("mock-model");
    expect(env.provider).toBe("openai");
    expect(env.search.backend).toBe("exa");
    expect(env.search.mode).toBe("auto");
    expect(typeof env.search.keyed).toBe("boolean");
    expect(env.profile.permissionMode).toBe("yolo");
    expect(env.profile.sandboxMode).toBe("off");
  });

  it("reflects an explicit search backend without leaking credentials", async () => {
    session = await makeSession({
      provider: "brave",
      apiKey: "env-test-secret",
    });
    const env = session.introspection.getEnvironment();
    expect(env.search.backend).toBe("brave");
    expect(env.search.mode).toBe("explicit");
    expect(env.search.keyed).toBe(true);
    expect(JSON.stringify(env)).not.toContain("env-test-secret");
  });

  it("composition refreshes with permission posture — not a frozen snapshot", async () => {
    session = await makeSession();
    const before = session.introspection.getEnvironment();
    expect(before.profile.permissionMode).toBe("yolo");
    await session.permissions.setPermissionMode("ask");
    const after = session.introspection.getEnvironment();
    expect(after.profile.permissionMode).toBe("ask");
  });
});

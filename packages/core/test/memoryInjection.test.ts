import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "@codepilot/session/session.js";
import { autoMemoryDir } from "@codepilot/memory/autoMemory.js";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";

const instantProvider: ChatProvider = {
  name: "mock",
  defaultModel: "mock",
  smallModel: "mock",
  async *stream(): AsyncIterable<StreamEvent> {
    yield { kind: "text_delta", messageId: "m", text: "ok" };
    yield { kind: "done", finishReason: "stop" };
  },
};

describe("query-time recall rides the hashed injection log", () => {
  let dir: string | undefined;
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    session = undefined;
  });

  async function makeSession(autoMemoryEnabled: boolean): Promise<Session> {
    dir = mkdtempSync(join(tmpdir(), "cp-mem-inject-"));
    const mem = autoMemoryDir(dir);
    mkdirSync(mem, { recursive: true });
    writeFileSync(join(mem, "testing.md"), "- [project] run tests with pnpm test\n", "utf-8");
    session = new Session(`test_mem_inject_${Date.now()}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled,
      },
      model: "mock-model",
      provider: instantProvider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    return session;
  }

  it("records recalled notes as a relevant_memories injection and puts them on the volatile tail", async () => {
    const s = await makeSession(true);
    await s.turns.prompt("how do we run tests with pnpm?");
    const injections = s.events.filter((e): e is Extract<Event, { type: "context_injection" }> => e.type === "context_injection");
    const recalled = injections.filter((e) => e.channel === "relevant_memories");
    expect(recalled.length).toBeGreaterThan(0);
    expect(recalled.at(-1)!.text).toContain("pnpm test");
    expect(s.systemPromptCache?.volatileSuffix).toContain("relevant_memories");
    expect(s.systemPromptCache?.volatileSuffix).toContain("pnpm test");
  });

  it("injects nothing when memory is disabled, even if topic files exist", async () => {
    const s = await makeSession(false);
    await s.turns.prompt("how do we run tests with pnpm?");
    const injections = s.events.filter((e): e is Extract<Event, { type: "context_injection" }> => e.type === "context_injection");
    expect(injections.some((e) => e.channel === "relevant_memories" && e.text.includes("pnpm test"))).toBe(false);
    expect(s.systemPromptCache?.volatileSuffix ?? "").not.toContain("relevant_memories");
    expect(s.systemPromptCache?.volatileSuffix ?? "").not.toContain("pnpm test");
  });
});

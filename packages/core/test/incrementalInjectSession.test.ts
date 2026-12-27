import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import { Session } from "@codepilot/session/session.js";
import { sessionPath } from "@codepilot/session/sessionUtils.js";
import { renderInjectedVolatile } from "@codepilot/system-prompt";
import { afterEach, describe, expect, it } from "vitest";
import type { Event } from "../src/types.js";

function makeInstantProvider(wire: StreamChatOptions[]): ChatProvider {
  return {
    name: "mock",
    defaultModel: "mock",
    smallModel: "mock",
    async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
      wire.push(opts);
      yield { kind: "text_delta", messageId: "m", text: "ok" };
      yield { kind: "done", finishReason: "stop" };
    },
  };
}

function runtimeVolatileOf(opts: StreamChatOptions): string | undefined {
  const message = [...opts.messages].reverse().find((m) => {
    if (m.role !== "system") return false;
    const text = m.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    return text.includes("<runtime_context>");
  });
  if (!message) return undefined;
  const text = message.content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("\n");
  return /<runtime_context>\n([\s\S]*?)\n<\/runtime_context>/.exec(text)?.[1];
}

function lastRuntimeVolatile(wire: StreamChatOptions[]): string | undefined {
  for (let i = wire.length - 1; i >= 0; i--) {
    const volatile = runtimeVolatileOf(wire[i]!);
    if (volatile !== undefined) return volatile;
  }
  return undefined;
}

function frozenVolatile(session: Session): string {
  return renderInjectedVolatile(session.events.filter((e): e is Extract<Event, { type: "context_injection" }> => e.type === "context_injection"));
}

describe("session volatile injection log", () => {
  let dir: string | undefined;
  let session: Session | undefined;
  let wire: StreamChatOptions[] = [];

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    session = undefined;
    wire = [];
  });

  async function makeSession(): Promise<Session> {
    dir = mkdtempSync(join(tmpdir(), "cp-inject-"));
    wire = [];
    session = new Session(`test_inject_${Date.now()}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
      },
      model: "mock-model",
      provider: makeInstantProvider(wire),
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    return session;
  }

  it("appends 0 JSONL bytes when a no-change step rebuilds the volatile tail", async () => {
    const s = await makeSession();
    await s.turns.prompt("hello");
    expect(s.events.filter((e) => e.type === "context_injection").length).toBeGreaterThan(0);
    const path = sessionPath(s.id);
    const before = statSync(path).size;
    const injectionsBefore = s.events.filter((e) => e.type === "context_injection").length;
    await s.rebuildSystemPrompt({ scope: "volatile" });
    expect(s.events.filter((e) => e.type === "context_injection")).toHaveLength(injectionsBefore);
    expect(statSync(path).size).toBe(before);
  });

  it("replays the same volatile tail from the injection log after reload-style reconstruction", async () => {
    const s = await makeSession();
    await s.turns.prompt("hello");
    const events = s.events.filter((e): e is Extract<Event, { type: "context_injection" }> => e.type === "context_injection");
    expect(events.length).toBeGreaterThan(0);
    const rendered = renderInjectedVolatile(events);
    expect(rendered).toBe(renderInjectedVolatile(JSON.parse(JSON.stringify(events))));
    expect(s.systemPromptCache?.volatileSuffix).toBe(rendered);
    expect(s.systemPromptCache?.volatileSuffix).toContain("session_id:");
    expect(s.systemPromptCache?.volatileSuffix).toContain("scratch_dir:");
    expect(s.systemPromptCache?.volatileSuffix).not.toContain("scratch_dir: (unset)");
    // The provider wire carries the frozen log render, not a fresh assembly.
    expect(wire.length).toBeGreaterThan(0);
    expect(lastRuntimeVolatile(wire)).toBe(rendered);
    const disk = readFileSync(sessionPath(s.id), "utf8");
    expect(disk).toContain("context_injection");
  });

  it("reloads the same volatile tail from the injection log", async () => {
    const s = await makeSession();
    await s.turns.prompt("hello");
    const before = renderInjectedVolatile(s.events.filter((e): e is Extract<Event, { type: "context_injection" }> => e.type === "context_injection"));
    const id = s.id;
    const cwd = s.cwd;
    await s.lifecycle.dispose();
    wire = [];
    session = new Session(id, {
      cwd,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
      },
      model: "mock-model",
      provider: makeInstantProvider(wire),
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    const after = renderInjectedVolatile(session.events.filter((e): e is Extract<Event, { type: "context_injection" }> => e.type === "context_injection"));
    expect(after).toBe(before);
    expect(session.systemPromptCache?.volatileSuffix).toBe(before);
    // Reload keeps the frozen tail on the wire, including the real scratch dir.
    await session.turns.prompt("after reload");
    expect(wire.length).toBeGreaterThan(0);
    expect(lastRuntimeVolatile(wire)).toBe(frozenVolatile(session));
    expect(lastRuntimeVolatile(wire)).toContain("session_id:");
    expect(lastRuntimeVolatile(wire)).not.toContain("scratch_dir: (unset)");
  });

  it("forks render the child's own injection log, including inherited channels", async () => {
    const s = await makeSession();
    await s.turns.prompt("hello");
    const forked = await s.history.fork();
    try {
      const injections = forked.events.filter((e): e is Extract<Event, { type: "context_injection" }> => e.type === "context_injection");
      expect(injections.length).toBeGreaterThan(0);
      const rendered = renderInjectedVolatile(injections);
      expect(rendered).toContain(`session_id: ${forked.id}`);
      expect(rendered).not.toContain("scratch_dir: (unset)");
      expect(forked.systemPromptCache?.volatileSuffix).toBe(rendered);
      expect(forked.systemPromptCache?.volatileSuffix).toContain(`session_id: ${forked.id}`);
      expect(forked.systemPromptCache?.volatileSuffix).not.toContain("scratch_dir: (unset)");
      expect(renderInjectedVolatile(JSON.parse(JSON.stringify(injections)))).toBe(rendered);
      // Reopen the fork with a capturing provider: the wire tail is the child's frozen log.
      const forkId = forked.id;
      const forkCwd = forked.cwd;
      await forked.lifecycle.dispose();
      session = undefined;
      wire = [];
      const reopened = new Session(forkId, {
        cwd: forkCwd,
        config: {
          provider: "openai",
          model: "mock-model",
          apiKey: "x",
          permissionMode: "yolo",
          sandbox: { mode: "off" },
          autoCompact: false,
          autoMemoryEnabled: false,
        },
        model: "mock-model",
        provider: makeInstantProvider(wire),
        pluginRuntimes: false,
      });
      await reopened.lifecycle.init();
      await reopened.turns.prompt("forked turn");
      expect(wire.length).toBeGreaterThan(0);
      expect(lastRuntimeVolatile(wire)).toBe(frozenVolatile(reopened));
      expect(lastRuntimeVolatile(wire)).toContain(`session_id: ${forkId}`);
      await reopened.lifecycle.dispose();
    } finally {
      await forked.lifecycle.dispose().catch(() => undefined);
    }
  });
});

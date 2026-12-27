// Path-scoped rules end-to-end: a rule with paths frontmatter stays dormant
// until the session touches a matching file, activates into the volatile tail
// on the next turn, never moves the cached stable prefix, and survives reload
// (the touched-path set is re-seeded from the persisted transcript).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Session } from "@codepilot/session/session.js";
import { SESSIONS_DIR } from "@codepilot/session/sessionUtils.js";
import { textTurn, toolCallTurn } from "./helpers/sessionTestkit.js";
import { readPersistedEvents } from "./helpers/sessionTestkit.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";

/** Turn-scripted provider that is robust against background auxiliary calls:
 * title generation & friends carry no system prompt, so they get a fixed
 * response WITHOUT consuming the next scripted turn — the strict FIFO
 * indexing of the plain scripted provider would feed tool-call script
 * entries to the title writer and silently drop the tool execution under
 * test. */
class TurnScriptedProvider implements ChatProvider {
  readonly name = "scripted";
  defaultModel = "mock";
  smallModel = "mock";
  readonly calls: StreamChatOptions[] = [];
  private step = 0;
  constructor(private readonly script: StreamEvent[][]) {}
  async *stream(opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls.push(opts);
    const hasSystem = (opts.messages ?? []).some((m) => m.role === "system");
    if (!hasSystem) {
      yield { kind: "text_delta", messageId: "aux", text: "auxiliary" };
      yield { kind: "done", finishReason: "stop" };
      return;
    }
    const entry = this.script[this.step++] ?? [
      { kind: "text_delta" as const, messageId: "fallback", text: "done" },
      { kind: "done" as const, finishReason: "stop" as const },
    ];
    for (const event of entry) yield event;
  }
}

const dirs: string[] = [];
const ids: string[] = [];
const sessions: Session[] = [];

afterEach(async () => {
  for (const s of sessions.splice(0)) await s.lifecycle.dispose().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const id of ids.splice(0)) {
    for (const suffix of ["jsonl", "title", "cwd", "state", "history.md", "lock", "inbox.json"]) {
      rmSync(join(SESSIONS_DIR, `${id}.${suffix}`), { force: true });
    }
  }
});

const RULE_BODY = "When editing TypeScript source, keep imports sorted.";

function workspace(): string {
  const cwd = mkdtempSync(join(tmpdir(), "cp-psr-"));
  dirs.push(cwd);
  mkdirSync(join(cwd, ".codepilot", "rules"), { recursive: true });
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(cwd, ".codepilot", "rules", "ts-rules.md"), `---\npaths: ["src/**/*.ts"]\n---\n${RULE_BODY}\n`);
  return cwd;
}

async function makeSession(id: string, cwd: string, provider: TurnScriptedProvider): Promise<Session> {
  const s = new Session(id, {
    cwd,
    config: {
      provider: "openai",
      model: "mock",
      apiKey: "x",
      baseURL: "http://127.0.0.1:9/v1",
      permissionMode: "yolo",
      sandbox: { mode: "off" },
      autoMemoryEnabled: false,
      stopVerify: "off",
    },
    model: "mock",
    provider,
  });
  sessions.push(s);
  await s.lifecycle.init();
  return s;
}

/** prompt() admits asynchronously — poll the persisted transcript for the
 * closing idle status, the same settling oracle the golden suite uses. */
async function settle(id: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 50));
    const events = readPersistedEvents(id);
    const statuses = events.filter((e) => e.type === "status");
    const last = statuses[statuses.length - 1] as { status?: string } | undefined;
    if (last?.status === "idle") return;
  }
  throw new Error("session never settled");
}

function systemOf(provider: TurnScriptedProvider, callIndex: number): string {
  // Index over turn calls only — auxiliary (system-less) calls like title
  // generation interleave in the raw call log.
  const turnCalls = provider.calls.filter((c) => (c.messages ?? []).some((m) => m.role === "system"));
  const call = turnCalls[callIndex];
  if (!call) return "";
  // The system prompt travels as the system role message inside the request,
  // not as a separate wire field.
  return (call.messages ?? [])
    .filter((m) => m.role === "system")
    .map((m) => JSON.stringify(m.content))
    .join("\n");
}

describe("path-scoped rules", () => {
  it("dormant before any matching touch, active after, stable prefix unmoved", async () => {
    const cwd = workspace();
    const id = `psr_${randomUUID().slice(0, 8)}`;
    ids.push(id);
    const provider = new TurnScriptedProvider([
      textTurn("first answer"),
      toolCallTurn({
        type: "tool_use",
        id: "c1",
        name: "write_file",
        input: { path: "src/out.ts", content: "x" },
      }),
      textTurn("done writing"),
      textTurn("third answer"),
    ]);
    const s = await makeSession(id, cwd, provider);

    // Turn 1: no file touched — the rule must not appear in the prompt.
    await s.turns.prompt("hello");
    await settle(id);
    const firstPrompt = systemOf(provider, 0);
    expect(firstPrompt).not.toContain(RULE_BODY);
    const stableBefore = s.systemPromptCache?.stableContext ?? "";
    expect(stableBefore.length).toBeGreaterThan(0);

    // Turn 2: writes src/out.ts — the touch is observed mid-turn...
    await s.turns.prompt("write the file");
    await settle(id);
    const msgEvents = s.events.filter((e) => e.type === "message" && e.role === "assistant");
    const _shapes = msgEvents.map((e) =>
      (e.content ?? []).map((b) => `${b.type}${b.type === "tool_use" ? `:${JSON.stringify(b.input).slice(0, 60)}` : ""}`).join("|"),
    );
    expect(s.touchedPaths.has("src/out.ts")).toBe(true);

    // Turn 3: ...so the rule rides the volatile tail of the next prompt.
    await s.turns.prompt("anything else");
    await settle(id);
    const thirdPrompt = systemOf(provider, 3);

    expect(thirdPrompt).toContain("<path_scoped_rules>");

    // Cache-prefix stability: the stable context is byte-identical across
    // activation — rules live exclusively in the volatile tail.
    expect(s.systemPromptCache?.stableContext ?? "").toBe(stableBefore);
  }, 40_000);

  it("reload re-seeds activation from the persisted transcript", async () => {
    const cwd = workspace();
    const id = `psr_${randomUUID().slice(0, 8)}`;
    ids.push(id);
    const provider = new TurnScriptedProvider([
      toolCallTurn({
        type: "tool_use",
        id: "c1",
        name: "write_file",
        input: { path: "src/out.ts", content: "x" },
      }),
      textTurn("done"),
    ]);
    const s = await makeSession(id, cwd, provider);
    await s.turns.prompt("write it");
    await settle(id);
    expect(s.touchedPaths.has("src/out.ts")).toBe(true);

    // Fresh session object over the same transcript: the touched set must be
    // rebuilt from durable history without any new tool call.
    const provider2 = new TurnScriptedProvider([textTurn("resumed")]);
    const s2 = await makeSession(id, cwd, provider2);
    expect(s2.touchedPaths.has("src/out.ts")).toBe(true);
    await s2.turns.prompt("continue");
    await settle(id);
    expect(systemOf(provider2, 0)).toContain(RULE_BODY);
  }, 40_000);
});

// End-to-end wiring proof: a model capability's instructionsRef resolves
// through the config's template map and the template text lands in the
// session's static system-prompt prefix. Unknown refs contribute nothing
// rather than failing prompt assembly.

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "../src/session.js";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";

function textProvider(reply: string): ChatProvider {
  return {
    name: "mock",
    defaultModel: "mock",
    smallModel: "mock",
    async *stream(): AsyncIterable<StreamEvent> {
      yield { kind: "text_delta", messageId: "m1", text: reply };
      yield { kind: "usage", usage: { input: 100, output: 10 } };
      yield { kind: "done", finishReason: "stop" };
    },
  };
}

describe("instructionsRef capability wiring", () => {
  let dir: string;
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    session = undefined;
  });

  async function makeSession(extra: { instructionsRef?: string; templates?: Record<string, string> }): Promise<Session> {
    dir = mkdtempSync(join(tmpdir(), "instrref-"));
    const s = new Session(`test_instr_${Date.now()}`, {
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
        ...(extra.templates ? { instructionsTemplates: extra.templates } : {}),
        ...(extra.instructionsRef
          ? {
              providers: {
                openai: {
                  modelCapabilities: {
                    "mock-model": {
                      contextWindow: 200_000,
                      instructionsRef: extra.instructionsRef,
                    },
                  },
                },
              },
            }
          : {}),
      } as never,
      model: "mock-model",
      provider: textProvider("hi"),
      pluginRuntimes: false,
    });
    await s.lifecycle.init();
    return s;
  }

  function staticPrefix(s: Session): string {
    return (s as never as { systemPromptCache?: { staticPrefix: string } }).systemPromptCache?.staticPrefix ?? "";
  }

  it("a resolvable ref lands the template text in the static prefix", async () => {
    session = await makeSession({
      instructionsRef: "terse",
      templates: { terse: "Answer in terse single sentences." },
    });
    expect(staticPrefix(session)).toContain("Answer in terse single sentences.");
  });

  it("an unknown ref contributes nothing and does not crash assembly", async () => {
    session = await makeSession({
      instructionsRef: "missing-template",
      templates: { terse: "unused" },
    });
    expect(staticPrefix(session)).not.toContain("model-instructions");
    expect(staticPrefix(session).length).toBeGreaterThan(100);
  });

  it("no capability declaration means no model instructions even when templates exist", async () => {
    session = await makeSession({
      templates: { terse: "Answer in terse single sentences." },
    });
    expect(staticPrefix(session)).not.toContain("Answer in terse single sentences.");
  });

  it("a claude model receives the builtin family delta when no template resolves", async () => {
    dir = mkdtempSync(join(tmpdir(), "instrref-"));
    session = new Session(`test_instr_family_${Date.now()}`, {
      cwd: dir,
      config: {
        provider: "anthropic",
        model: "claude-sonnet-4",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        maxRetries: 0,
        retryAbortOnDelayMs: 1,
      } as never,
      model: "claude-sonnet-4",
      provider: textProvider("hi"),
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    expect(staticPrefix(session)).toContain("Issue independent tool calls together in one turn.");
  });
});

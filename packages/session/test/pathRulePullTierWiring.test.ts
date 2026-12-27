// End-to-end wiring proof: a description-tiered rule's body stays out of the
// assembled session prompt while its pull index entry (description + exact
// rule path) lands in the same audit-visible rules section the active rules
// render into. Pathless rules without a description stay resident — the tier
// must not reshuffle existing projects' prompts.

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

describe("description pull-tier prompt wiring", () => {
  let dir: string;
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    session = undefined;
  });

  async function makeSession(rules: Record<string, string>): Promise<Session> {
    dir = mkdtempSync(join(tmpdir(), "pulltier-"));
    const rulesDir = join(dir, ".codepilot", "rules");
    mkdirSync(rulesDir, { recursive: true });
    for (const [name, text] of Object.entries(rules)) {
      writeFileSync(join(rulesDir, name), text);
    }
    const s = new Session(`test_pull_${Date.now()}`, {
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
      } as never,
      model: "mock-model",
      provider: textProvider("hi"),
      pluginRuntimes: false,
    });
    await s.lifecycle.init();
    return s;
  }

  function fullPrompt(s: Session): string {
    return (s as never as { systemPromptCache?: { full: string } }).systemPromptCache?.full ?? "";
  }

  it("a description-tiered rule contributes its index entry but never its body", async () => {
    session = await makeSession({
      "api-style.md": "---\ndescription: API design conventions\n---\nUse nouns not verbs in endpoints.\n",
    });
    const prompt = fullPrompt(session);
    expect(prompt).toContain("API design conventions");
    expect(prompt).toContain(".codepilot/rules/api-style.md");
    expect(prompt).not.toContain("Use nouns not verbs in endpoints.");
  });

  it("a pathless rule without description stays fully resident", async () => {
    session = await makeSession({ "plain.md": "Always-on body text.\n" });
    expect(fullPrompt(session)).toContain("Always-on body text.");
  });

  it("a broken paths list is reported and never becomes a resident rule", async () => {
    session = await makeSession({
      "broken.md": "---\npaths: [\n---\nMUST NOT BECOME RESIDENT\n",
      "plain.md": "Always-on body text.\n",
    });
    const prompt = fullPrompt(session);
    expect(prompt).toContain("Always-on body text.");
    expect(prompt).not.toContain("MUST NOT BECOME RESIDENT");
    const notices = session.events.filter((e) => e.type === "system_notice");
    expect(notices.some((e) => "text" in e && String(e.text).includes("broken.md"))).toBe(true);
  });
});

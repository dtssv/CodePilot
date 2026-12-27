// The auto-permission reviewer as the adjudication chain's builtin-tier final
// element: a hook allow is a verdict the reviewer may tighten — never one that
// bypasses it — while a hook deny settles before the reviewer spends a token.
// Plus the coverage contract: every review episode lands in the audit event,
// including the ones a human or hook finally decided.

import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentDeps, runAgent } from "@codepilot/agentloop/agent.js";
import type { ChatProvider, StreamChatOptions, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { PermissionResolution } from "@codepilot/contracts/permissions.js";
import type { Event } from "@codepilot/contracts/events.js";
import { HookEngine } from "@codepilot/hooks/hooks.js";
import { PermissionEngine } from "@codepilot/permissions/permissions.js";
import type { PermissionClassifier } from "@codepilot/permissions/permissionClassifier.js";
import { ToolRegistry } from "@codepilot/kernel/types.js";
import { writeFileTool } from "@codepilot/tools/writeFile.js";
import { redactSecrets } from "@codepilot/trust/redact.js";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

class OneWriteThenDone implements ChatProvider {
  readonly name = "scripted";
  defaultModel = "m";
  smallModel = "m";
  calls = 0;
  constructor(private readonly path = "out.txt") {}
  async *stream(_opts: StreamChatOptions): AsyncIterable<StreamEvent> {
    this.calls++;
    if (this.calls === 1) {
      yield {
        kind: "tool_call",
        messageId: "m1",
        toolCall: {
          type: "tool_use",
          id: "tc1",
          name: "write_file",
          input: { path: this.path, content: "x" },
        },
      } as StreamEvent;
      yield { kind: "done", finishReason: "tool_use" };
      return;
    }
    yield { kind: "text_delta", messageId: "m2", text: "done" };
    yield { kind: "done", finishReason: "stop" };
  }
}

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function decisionHook(file: string, json: string): string {
  writeFileSync(join(dir, file), `#!/bin/sh\ncat >/dev/null\necho '${json}'\n`, { mode: 0o755 });
  return `sh ${file}`;
}

function harness(opts: {
  classifier: PermissionClassifier;
  classifySpy?: (input: unknown) => void;
  hooks?: () => ConstructorParameters<typeof HookEngine>[0];
  history?: Event[];
}) {
  dir = mkdtempSync(join(tmpdir(), "cp-revchain-"));
  const tools = new ToolRegistry();
  tools.register(writeFileTool as never);
  tools.register({
    name: "bash",
    description: "run a shell command",
    inputSchema: z.object({ command: z.string() }),
    permission: "execute" as const,
    async execute() {
      return { content: "ok" };
    },
  } as never);
  const hookEngine = new HookEngine(opts.hooks ? opts.hooks() : {}, dir);
  hookEngine.setTrustInert();
  const prompts: string[] = [];
  const spy = opts.classifySpy;
  const classifier: PermissionClassifier = {
    classify: (input, signal) => {
      spy?.(input);
      return opts.classifier.classify(input, signal);
    },
  };
  const deps: AgentDeps = {
    provider: new OneWriteThenDone(),
    tools,
    artifacts: new ArtifactStore(join(dir, ".codepilot", "artifacts")),
    permissions: new PermissionEngine({ permissionMode: "auto" }),
    redactText: redactSecrets,
    config: { model: "m", permissionMode: "auto" } as never,
    cwd: dir,
    hooks: hookEngine as never,
    permissionClassifier: classifier,
    onPermissionRequest: () => {
      prompts.push("prompt");
      return Promise.resolve("allow" as PermissionResolution);
    },
  };
  return { deps, prompts };
}

describe("reviewer as the chain's builtin-tier final element", () => {
  it("a hook allow does not bypass the reviewer: classifier deny tightens it to a final deny", async () => {
    let classifyCalls = 0;
    const { deps, prompts } = harness({
      classifier: {
        classify: async () => ({
          decision: "deny",
          reason: "reviewer: disproportionate write",
        }),
      },
      classifySpy: () => classifyCalls++,
      hooks: () => ({
        PermissionCheck: [
          {
            matcher: "*",
            command: decisionHook("allow.sh", '{"decision":"allow","reason":"org approves writes"}'),
          },
        ],
      }),
    });
    await runAgent({ history: [], userText: "go" }, deps);
    expect(classifyCalls).toBe(1);
    expect(prompts).toEqual([]);
    expect(existsSync(join(dir, "out.txt"))).toBe(false);
  });

  it("a hook allow stands when the reviewer abstains (uncertain)", async () => {
    const { deps, prompts } = harness({
      classifier: { classify: async () => ({ decision: "uncertain" }) },
      hooks: () => ({
        PermissionCheck: [
          {
            matcher: "*",
            command: decisionHook("allow.sh", '{"decision":"allow","reason":"org approves writes"}'),
          },
        ],
      }),
    });
    await runAgent({ history: [], userText: "go" }, deps);
    expect(prompts).toEqual([]);
    expect(existsSync(join(dir, "out.txt"))).toBe(true);
  });

  it("a hook deny settles before the reviewer runs: zero classification tokens spent", async () => {
    let classifyCalls = 0;
    const { deps } = harness({
      classifier: { classify: async () => ({ decision: "allow" }) },
      classifySpy: () => classifyCalls++,
      hooks: () => ({
        PermissionCheck: [
          {
            matcher: "*",
            command: decisionHook("deny.sh", '{"decision":"deny","reason":"writes frozen"}'),
          },
        ],
      }),
    });
    await runAgent({ history: [], userText: "go" }, deps);
    expect(classifyCalls).toBe(0);
    expect(existsSync(join(dir, "out.txt"))).toBe(false);
  });

  it("hook silence plus reviewer allow executes with no prompt", async () => {
    const { deps, prompts } = harness({
      classifier: { classify: async () => ({ decision: "allow" }) },
      hooks: () => ({
        PermissionCheck: [
          {
            matcher: "*",
            command: decisionHook("ask.sh", '{"decision":"ask"}'),
          },
        ],
      }),
    });
    await runAgent({ history: [], userText: "go" }, deps);
    expect(prompts).toEqual([]);
    expect(existsSync(join(dir, "out.txt"))).toBe(true);
  });
});

describe("review evidence and coverage", () => {
  it("the classify input carries the shadow transcript, not a one-line summary", async () => {
    let seen:
      | {
          transcript?: string;
          recentActivity?: string;
          transcriptTokens?: number;
        }
      | undefined;
    const { deps } = harness({
      classifier: { classify: async () => ({ decision: "allow" }) },
      classifySpy: (input) => {
        seen = input as typeof seen;
      },
    });
    // High-evidence scene: five repeated reads of the same file precede the
    // write. The reviewer must see the repetition itself, not a digest of it.
    const history: Event[] = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "inspect then update config" }],
      } as Event,
      ...Array.from({ length: 5 }, (_, i) => [
        {
          type: "tool_call",
          id: `c${i}`,
          name: "read_file",
          input: { path: "config.ts" },
        } as Event,
        {
          type: "tool_result",
          toolCallId: `c${i}`,
          name: "read_file",
          content: "export const x = 1",
        } as Event,
      ]).flat(),
    ];
    await runAgent({ history, userText: "" }, deps);
    expect(seen).toBeDefined();
    expect(seen!.transcript).toBeDefined();
    expect(seen!.recentActivity).toBeUndefined();
    // The repeated reads are the evidence: every one of them visible.
    const reads = seen!.transcript!.split("\n").filter((l) => l.includes("read_file"));
    expect(reads.length).toBe(5);
    expect(seen!.transcript).toContain("user: inspect then update config");
    expect(seen!.transcriptTokens).toBeGreaterThan(0);
  });

  it("the audit event records the review episode even when the human decided", async () => {
    const events: Event[] = [];
    const { deps } = harness({
      classifier: {
        classify: async () => ({
          decision: "uncertain",
          confidence: 0.5,
          demotedFrom: "allow",
        }),
      },
    });
    const origEmit = deps.onEvent;
    deps.onEvent = async (e) => {
      events.push(e);
      await origEmit?.(e);
    };
    await runAgent({ history: [], userText: "go" }, deps);
    const audit = events.find((e) => e.type === "permission_decision") as Extract<Event, { type: "permission_decision" }> | undefined;
    expect(audit).toBeDefined();
    // The human allowed the prompt, but the reviewer's uncertain episode —
    // including the demotion honesty — is on the record.
    expect(audit!.classifier).toBeDefined();
    expect(audit!.classifier!.verdict).toBe("uncertain");
    expect(audit!.classifier!.demotedFrom).toBe("allow");
    expect(audit!.classifier!.confidence).toBe(0.5);
  });

  it("the audit records verdict, confidence and evidence cost for a decisive review", async () => {
    const events: Event[] = [];
    const { deps } = harness({
      classifier: {
        classify: async () => ({
          decision: "deny",
          reason: "unrelated to the stated goal",
          confidence: 0.85,
          evidenceCited: "user: fix the typo",
        }),
      },
    });
    const origEmit = deps.onEvent;
    deps.onEvent = async (e) => {
      events.push(e);
      await origEmit?.(e);
    };
    await runAgent({ history: [], userText: "go" }, deps);
    const audit = events.find((e) => e.type === "permission_decision") as Extract<Event, { type: "permission_decision" }> | undefined;
    expect(audit!.source).toBe("classifier");
    expect(audit!.classifier!.verdict).toBe("deny");
    expect(audit!.classifier!.confidence).toBe(0.85);
    expect(audit!.classifier!.evidenceCited).toBe("user: fix the typo");
    expect(audit!.classifier!.evidenceTokens).toBeGreaterThan(0);
  });

  it("untrusted transcript content reaches the reviewer redacted", async () => {
    let seen: { transcript?: string } | undefined;
    const { deps } = harness({
      classifier: { classify: async () => ({ decision: "allow" }) },
      classifySpy: (input) => {
        seen = input as typeof seen;
      },
    });
    const history: Event[] = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [
          {
            type: "text",
            text: "use key sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
          },
        ],
      } as Event,
    ];
    await runAgent({ history, userText: "" }, deps);
    expect(seen?.transcript).toBeDefined();
    expect(seen!.transcript!).not.toContain("sk-ant-api03-AAAA");
  });
});

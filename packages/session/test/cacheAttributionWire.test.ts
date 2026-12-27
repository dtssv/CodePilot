// Session-wire attribution: WeakMap host keying, compaction flag arming and
// consumption, sent-byte drift detection end to end through the wire seam.

import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import { streamOnce } from "@codepilot/agentloop/streamOnce.js";
import { serializeSentPrefix } from "@codepilot/context/cacheAttribution.js";
import { analyzeCacheWaste } from "@codepilot/context/cacheStats.js";
import type { ChatProvider, ProviderMessage, ProviderToolDef, StreamChatOptions } from "@codepilot/contracts/chatProvider.js";
import { noteCompactionForCacheAttribution, noteSentPrefixForCacheAttribution, recordTurnForCacheAttribution } from "../src/cacheAttributionWire.js";
import { describe, expect, it } from "vitest";

const tools = [{ name: "bash", description: "run", inputSchema: { type: "object" } }];
const systemPrompt = "system v1";
const messages = [{ role: "user", content: [{ type: "text", text: "hello" }] }];

function feed(
  host: object,
  overrides: {
    usage?: { input: number; cacheRead?: number; cacheWrite?: number };
    providerKey?: string;
    tools?: unknown;
    systemPrompt?: unknown;
    messages?: unknown;
  } = {},
) {
  noteSentPrefixForCacheAttribution(host, {
    tools: overrides.tools ?? tools,
    systemPrompt: overrides.systemPrompt ?? systemPrompt,
    systemPromptBlocks: [],
    messages: overrides.messages ?? messages,
  });
  return recordTurnForCacheAttribution(host, {
    usage: overrides.usage ?? { input: 8000, cacheRead: 0, cacheWrite: 6000 },
    providerKey: overrides.providerKey ?? "anthropic/claude-x",
  });
}

describe("cache attribution session wire", () => {
  it("state is isolated per host object", () => {
    const a = {};
    const b = {};
    feed(a); // first turn for a only
    const r = feed(b);
    expect(r.miss).toBe(false);
    expect(r.detail).toContain("cold");
  });

  it("compaction note arms exactly one turn then clears", () => {
    const host = {};
    feed(host);
    noteCompactionForCacheAttribution(host);
    const r1 = feed(host, {
      usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 },
    });
    expect(r1.cause).toBe("compaction");
    const r2 = feed(host, {
      usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 },
    });
    expect(r2.cause).not.toBe("compaction");
  });

  it("system prompt drift is detected from the sent prefix", () => {
    const host = {};
    feed(host);
    const r = feed(host, {
      usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 },
      systemPrompt: "system v2 — edited",
    });
    expect(r.cause).toBe("system");
  });

  it("tool schema drift is detected from the sent prefix", () => {
    const host = {};
    feed(host);
    const r = feed(host, {
      usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 },
      tools: [
        {
          name: "bash",
          description: "run differently",
          inputSchema: { type: "object" },
        },
      ],
    });
    expect(r.cause).toBe("tools");
  });

  it("history rewrite is detected from the sent prefix", () => {
    const host = {};
    feed(host);
    const r = feed(host, {
      usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 },
      messages: [{ role: "user", content: [{ type: "text", text: "hello rewritten" }] }],
    });
    expect(r.cause).toBe("history");
  });

  it("stable everything with a warm read → no miss surfaces", () => {
    const host = {};
    feed(host);
    const r = feed(host, {
      usage: { input: 9000, cacheRead: 5500, cacheWrite: 400 },
    });
    expect(r.miss).toBe(false);
  });
});

// Actual `streamOnce` wire requests with the trailing runtime_context system
// message. Normal append-only turns only change that volatile note; neither
// the live tracker nor analyzeCacheWaste may call that a history rewrite.
async function captureWire(args: {
  systemPrompt?: string;
  history: ProviderMessage[];
  tools?: ProviderToolDef[];
  volatileSuffix: string;
}): Promise<StreamChatOptions> {
  let captured: StreamChatOptions | undefined;
  const provider = {
    name: "capture",
    defaultModel: "m",
    smallModel: "m",
    // biome-ignore lint/correctness/useYield: capture-only mock provider
    async *stream(opts: StreamChatOptions) {
      captured = opts;
    },
  } as unknown as ChatProvider;
  const systemPrompt = {
    staticPrefix: args.systemPrompt ?? "static system",
    stableContext: "<environment>stable</environment>",
    volatileSuffix: args.volatileSuffix,
    dynamicSuffix: "<environment>stable</environment>",
    full: "",
  };
  const deps = {
    cwd: "/tmp/cache-attribution-wire",
    config: { model: "m" },
    systemPrompt,
    promptCacheKey: "sess",
  } as unknown as AgentDeps;
  for await (const _ of streamOnce(provider, deps, args.history, args.tools ?? tools, "mid")) void _;
  expect(captured).toBeDefined();
  expect(
    captured!.messages.some((m) => {
      if (m.role !== "system") return false;
      const text = m.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      return text.includes("<runtime_context>");
    }),
  ).toBe(true);
  return captured!;
}

function snapshotOf(request: StreamChatOptions) {
  return serializeSentPrefix({
    tools: request.tools ?? [],
    system: {
      systemPrompt: request.systemPrompt ?? "",
      systemPromptBlocks: request.systemPromptBlocks ?? [],
    },
    messages: request.messages,
  });
}

async function wirePair(mutate: "append" | "tools" | "system" | "history") {
  const history: ProviderMessage[] = [
    { role: "user", content: [{ type: "text", text: "first question" }] },
    { role: "assistant", content: [{ type: "text", text: "first answer" }] },
  ];
  const base = await captureWire({ history, volatileSuffix: "now: T1" });
  let nextHistory = history;
  let nextTools = base.tools;
  let nextSystem: string | undefined = "static system";
  if (mutate === "append") {
    nextHistory = [
      ...history,
      { role: "user", content: [{ type: "text", text: "second question" }] },
      { role: "assistant", content: [{ type: "text", text: "second answer" }] },
      { role: "user", content: [{ type: "text", text: "third question" }] },
    ];
  } else if (mutate === "tools") {
    nextTools = [
      {
        name: "bash",
        description: "changed schema",
        inputSchema: { type: "object" },
      },
    ];
  } else if (mutate === "system") {
    nextSystem = "static system CHANGED";
  } else {
    nextHistory = [{ role: "user", content: [{ type: "text", text: "first question rewritten" }] }, ...history.slice(1)];
  }
  const next = await captureWire({
    systemPrompt: nextSystem,
    history: nextHistory,
    tools: nextTools,
    volatileSuffix: "now: T2",
  });
  return { base, next };
}

describe("cache attribution with real streamOnce runtime_context wires", () => {
  it("does not count a changed trailing runtime_context as a history rewrite in live attribution", async () => {
    const { base, next } = await wirePair("append");
    const host = {};
    noteSentPrefixForCacheAttribution(host, base);
    recordTurnForCacheAttribution(host, {
      usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 },
      providerKey: "anthropic/claude-x",
    });
    noteSentPrefixForCacheAttribution(host, next);
    const outcome = recordTurnForCacheAttribution(host, {
      usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 },
      providerKey: "anthropic/claude-x",
    });
    expect(outcome.cause).toBe("unknown");
  });

  it("still attributes tool, system, and history changes from real wires", async () => {
    for (const [mutate, expected] of [
      ["tools", "tools"],
      ["system", "system"],
      ["history", "history"],
    ] as const) {
      const { base, next } = await wirePair(mutate);
      const host = {};
      noteSentPrefixForCacheAttribution(host, base);
      recordTurnForCacheAttribution(host, {
        usage: { input: 8000, cacheRead: 0, cacheWrite: 6000 },
        providerKey: "anthropic/claude-x",
      });
      noteSentPrefixForCacheAttribution(host, next);
      const outcome = recordTurnForCacheAttribution(host, {
        usage: { input: 8000, cacheRead: 100, cacheWrite: 5000 },
        providerKey: "anthropic/claude-x",
      });
      expect(outcome.cause).toBe(expected);
    }
  });

  it("applies the same runtime_context-stripped prefix comparison in analyzeCacheWaste", async () => {
    for (const [mutate, expected] of [
      ["append", "unknown"],
      ["tools", "tools"],
      ["system", "system"],
      ["history", "history"],
    ] as const) {
      const { base, next } = await wirePair(mutate);
      const report = analyzeCacheWaste(
        [
          { at: 0, model: "m", input: 5_000, cacheRead: 4_000, sentPrefix: snapshotOf(base) },
          { at: 1_000, model: "m", input: 8_000, cacheRead: 0, sentPrefix: snapshotOf(next) },
        ],
        60_000,
      );
      expect(report.misses.find((m) => m.turnIndex === 1)?.cause).toBe(expected);
    }
  });
});

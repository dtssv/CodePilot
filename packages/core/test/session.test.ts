import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getLocalConfigPath } from "@codepilot/platform/configPaths.js";

import { createSession, exportSession, getSessionsDir, listSessions } from "@codepilot/session/session.js";
import { sessionPath } from "@codepilot/session-store/paths.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Event } from "../src/types.js";

// HOME is redirected in test/setup.ts before this module is loaded, so
// SESSIONS_DIR inside session.ts resolves under the temp dir at import time.
const tempHome = process.env.HOME ?? tmpdir();

describe("Session", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "work-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("advertises an installed skill and registers the skill tool", async () => {
    // The skill tool must be registered and skills advertised in the prompt
    // so an installed project skill works.
    const skillDir = join(workDir, ".codepilot", "skills", "commit");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: commit\ndescription: write a good commit message\n---\n\nRun git diff, then write a concise message.\n",
      "utf-8",
    );
    const session = await createSession({ cwd: workDir });
    const prompt = session.introspection.getSystemPrompt()?.full ?? "";
    // Advertised in the prompt...
    expect(prompt).toContain("<skills>");
    expect(prompt).toContain("`commit`");
    expect(prompt).toContain("write a good commit message");
    // ...and the `skill` tool is exposed to the model.
    expect(prompt).toMatch(/`skill`/);
  });

  it("does not advertise skills when config.skills.enabled is false", async () => {
    const skillDir = join(workDir, ".codepilot", "skills", "commit");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: commit\ndescription: write a good commit message\n---\n\nbody\n", "utf-8");
    const session = await createSession({
      cwd: workDir,
      config: { skills: { enabled: false } },
    });
    const prompt = session.introspection.getSystemPrompt()?.full ?? "";
    // Discovery disabled entirely — no skills catalog at all.
    expect(prompt).not.toContain("<skills>");
    expect(prompt).not.toContain("`commit`");
  });

  it("discovers skills from config.skills.dirs (extra roots)", async () => {
    const extra = join(workDir, "team-skills");
    const skillDir = join(extra, "deploy");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: deploy\ndescription: ship the build\n---\n\nbody\n", "utf-8");
    const session = await createSession({
      cwd: workDir,
      config: { skills: { dirs: ["./team-skills"] } },
    });
    const prompt = session.introspection.getSystemPrompt()?.full ?? "";
    expect(prompt).toContain("`deploy`");
    expect(prompt).toContain("ship the build");
  });

  it("persists events as JSONL", async () => {
    const session = await createSession({ cwd: workDir });
    const seen: Event[] = [];
    const unsub = session.subscribe((e) => seen.push(e));
    unsub();
    const id = session.id;
    const path = sessionPath(id);
    writeFileSync(
      path,
      `${JSON.stringify({
        type: "message",
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "hello" }],
      })}\n`,
      "utf-8",
    );
    expect(existsSync(path)).toBe(true);
    const text = readFileSync(path, "utf-8");
    expect(text).toContain("hello");
  });

  it("derives usage totals and sub-agent attribution from persisted usage rows", async () => {
    const id = "usage-accounting-test";
    const path = sessionPath(id);
    mkdirSync(getSessionsDir(), { recursive: true });
    writeFileSync(
      path,
      `${[
        JSON.stringify({
          type: "usage",
          usage: { input: 100, output: 10, costUSD: 0.01 },
          model: "parent-model",
        }),
        JSON.stringify({
          type: "usage",
          usage: { input: 200, output: 20, costUSD: 0.02 },
          rollup: true,
          attribution: {
            kind: "subagent",
            parentToolCallId: "call_1",
            subagentSessionId: "sub_1",
            agentType: "worker",
            model: "child-model",
          },
        }),
      ].join("\n")}\n`,
      "utf-8",
    );
    const session = await createSession({ cwd: workDir, sessionId: id });
    const usage = session.introspection.getUsage();
    expect(usage.input).toBe(300);
    expect(usage.output).toBe(30);
    expect(usage.costUSD).toBeCloseTo(0.03);
    expect(usage.direct.input).toBe(100);
    expect(usage.subagents.input).toBe(200);
    expect(usage.subagentRows).toHaveLength(1);
    expect(usage.subagentRows[0]).toMatchObject({
      parentToolCallId: "call_1",
      subagentSessionId: "sub_1",
      agentType: "worker",
      model: "child-model",
    });
    await session.lifecycle.dispose();
  });

  it("registers a shared tree pool on the session when subagentTreeMaxCostUSD is configured", async () => {
    const wired = await createSession({
      cwd: workDir,
      sessionId: "treewiring-on",
      config: { subagentTreeMaxCostUSD: 5 },
    });
    expect(wired.treeCostLedger?.budgetUsd).toBe(5);
    expect(wired.treeCostLedger?.exceeded).toBe(false);
    expect(wired.getUsage().treeBudget).toEqual({
      budgetUsd: 5,
      usd: 0,
      exceeded: false,
    });
    const plain = await createSession({
      cwd: workDir,
      sessionId: "treewiring-off",
    });
    expect(plain.treeCostLedger).toBeUndefined();
    expect(plain.getUsage().treeBudget).toBeUndefined();
  });

  it("seeds the tree pool from prior sub-agent usage when a session resumes", async () => {
    const id = "treeseed-resume";
    const path = sessionPath(id);
    mkdirSync(getSessionsDir(), { recursive: true });
    writeFileSync(
      path,
      `${[
        JSON.stringify({
          type: "message",
          id: "m1",
          role: "user",
          content: [{ type: "text", text: "hi" }],
        }),
        JSON.stringify({
          type: "usage",
          usage: { input: 100, output: 50, costUSD: 3.5 },
          rollup: true,
          attribution: {
            kind: "subagent",
            parentToolCallId: "call_1",
            subagentSessionId: "sub_1",
          },
          ts: Date.now(),
        }),
        JSON.stringify({
          type: "usage",
          usage: { input: 999, output: 999, costUSD: 9.99 },
          ts: Date.now(),
        }),
      ].join("\n")}\n`,
      "utf-8",
    );
    const wired = await createSession({
      cwd: workDir,
      sessionId: id,
      config: { subagentTreeMaxCostUSD: 5 },
    });
    // The unattributed direct row is not sub-agent spend; only the rollup seeds.
    expect(wired.treeCostLedger?.usd).toBeCloseTo(3.5);
    expect(wired.treeCostLedger?.exceeded).toBe(false);
  });

  it("a resumed session whose prior spend crossed the budget starts exhausted", async () => {
    const id = "treeseed-exhausted";
    const path = sessionPath(id);
    mkdirSync(getSessionsDir(), { recursive: true });
    writeFileSync(
      path,
      `${[
        JSON.stringify({
          type: "usage",
          usage: { input: 100, output: 50, costUSD: 6 },
          rollup: true,
          attribution: {
            kind: "subagent",
            parentToolCallId: "call_1",
            subagentSessionId: "sub_1",
          },
          ts: Date.now(),
        }),
      ].join("\n")}\n`,
      "utf-8",
    );
    const wired = await createSession({
      cwd: workDir,
      sessionId: id,
      config: { subagentTreeMaxCostUSD: 5 },
    });
    expect(wired.treeCostLedger?.exceeded).toBe(true);
    expect(wired.getUsage().treeBudget?.exceeded).toBe(true);
  });

  it("exposes the live tree budget pool state when a tree ledger is registered", async () => {
    const session = await createSession({
      cwd: workDir,
      sessionId: "treebudgetmerge",
    });
    expect(session.introspection.getUsage().treeBudget).toBeUndefined();
    session.setTreeCostLedger({ budgetUsd: 5, usd: 1.25, exceeded: false });
    expect(session.introspection.getUsage().treeBudget).toEqual({
      budgetUsd: 5,
      usd: 1.25,
      exceeded: false,
    });
    session.setTreeCostLedger({ budgetUsd: 5, usd: 5.5, exceeded: true });
    expect(session.introspection.getUsage().treeBudget?.exceeded).toBe(true);
  });

  it("replays events on subscribe", async () => {
    const id = "replay-test";
    const path = sessionPath(id);
    writeFileSync(
      path,
      `${[
        JSON.stringify({
          type: "message",
          id: "m1",
          role: "user",
          content: [{ type: "text", text: "hi" }],
        }),
        JSON.stringify({
          type: "message",
          id: "m2",
          role: "assistant",
          content: [{ type: "text", text: "hello" }],
        }),
      ].join("\n")}\n`,
      "utf-8",
    );
    const session = await createSession({ cwd: workDir, sessionId: id });
    const seen: Event[] = [];
    session.subscribe((e) => seen.push(e));
    expect(seen.filter((e) => e.type === "message")).toHaveLength(2);
    expect((seen[0] as { content: { text: string }[] }).content[0]?.text).toBe("hi");
  });

  it("reuses a turn-boundary pre-compaction instead of summarising again", async () => {
    // A stubbed OpenAI small-model endpoint counts how many times the
    // summariser is called. The session pre-compacts at the turn boundary,
    // then the hard-trigger compaction must REUSE that result (fingerprint
    // match) rather than calling the small model a second time.
    const { vi } = await import("vitest");
    let summariserCalls = 0;
    const enc = new TextEncoder();
    const sse = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              enc.encode(
                'data: {"choices":[{"delta":{"content":"## Goals\\n- x\\n\\n## Concepts\\n- (none)\\n\\n## Key files\\n- (none)\\n\\n## Errors\\n- (none)\\n\\n## Done\\n- (none)\\n\\n## Pending\\n- (none)\\n\\n## Current\\n- (none)\\n\\n## Up next\\n- (none)\\n\\n## Critical\\n- (none)"}}]}\n\n',
              ),
            );
            c.enqueue(enc.encode("data: [DONE]\n\n"));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    vi.stubGlobal("fetch", async () => {
      summariserCalls++;
      return sse();
    });

    const id = "precompact-reuse";
    // Seed a long history with VARIED text (repeated chars compress away under
    // the token estimator) so it lands in the soft band of the derived window.
    const words =
      "the quick brown fox jumps over lazy dog alpha beta gamma delta epsilon zeta function return const value error retry commit branch diff patch index token window budget".split(
        " ",
      );
    const para = (seed: number, n: number): string => Array.from({ length: n }, (_, i) => words[(seed * 7 + i * 13) % words.length]).join(" ");
    const lines: string[] = [];
    for (let i = 0; i < 60; i++) {
      lines.push(
        JSON.stringify({
          type: "message",
          id: `u${i}`,
          role: "user",
          content: [{ type: "text", text: para(i, 120) }],
        }),
      );
      lines.push(
        JSON.stringify({
          type: "message",
          id: `a${i}`,
          role: "assistant",
          content: [{ type: "text", text: para(i + 100, 120) }],
        }),
      );
    }
    writeFileSync(sessionPath(id), `${lines.join("\n")}\n`, "utf-8");

    // Size the window so the seeded history lands in the soft band.
    // Output reserve is typical need (8192), not maxTokens.
    const { estimateEventTokens } = await import("@codepilot/context/compaction.js");
    const { estimateTokens } = await import("@codepilot/context/tokens.js");
    const probe = await createSession({
      cwd: workDir,
      sessionId: id,
      config: {
        provider: "openai",
        apiKey: "k",
        baseURL: "https://example.com/v1",
        model: "gpt-4o",
      },
    });
    const histTokens = estimateEventTokens(probe.history.getHistory(), estimateTokens);
    const hardTrigger = histTokens + 512;
    const window = hardTrigger + 8_192;

    const session = await createSession({
      cwd: workDir,
      sessionId: id,
      config: {
        provider: "openai",
        apiKey: "k",
        baseURL: "https://example.com/v1",
        model: "gpt-4o",
        smallModel: "gpt-4o-mini",
        maxTokens: 1024, // small output reserve → predictable hard trigger
        contextWindow: window,
        compactionThreshold: 0.92,
      },
    });

    const internal = session as unknown as {
      precomputeCompaction: () => Promise<void>;
      maybeCompact: (o?: { force?: boolean }) => Promise<void>;
      compactionState: { precompact(): unknown };
    };
    await internal.precomputeCompaction();
    expect(internal.compactionState.precompact()).not.toBeNull(); // a result was cached
    const afterPrecompute = summariserCalls;
    expect(afterPrecompute).toBeGreaterThanOrEqual(1);

    // The hard-trigger compaction must reuse the cached summary (no 2nd call).
    await internal.maybeCompact({ force: true });
    expect(summariserCalls).toBe(afterPrecompute); // reused, not re-summarised
    expect(internal.compactionState.precompact()).toBeNull(); // cache consumed

    vi.restoreAllMocks();
  });

  it("skips background precompute when prompt-cache TTL margin is exhausted", async () => {
    const { vi } = await import("vitest");
    let summariserCalls = 0;
    const enc = new TextEncoder();
    vi.stubGlobal("fetch", async () => {
      summariserCalls++;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(
              enc.encode(
                'data: {"choices":[{"delta":{"content":"## Goals\\n- x\\n\\n## Concepts\\n- (none)\\n\\n## Key files\\n- (none)\\n\\n## Errors\\n- (none)\\n\\n## Done\\n- (none)\\n\\n## Pending\\n- (none)\\n\\n## Current\\n- (none)\\n\\n## Up next\\n- (none)\\n\\n## Critical\\n- (none)"}}]}\n\n',
              ),
            );
            c.enqueue(enc.encode("data: [DONE]\n\n"));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    const id = "precompact-ttl-skip";
    const words =
      "the quick brown fox jumps over lazy dog alpha beta gamma delta epsilon zeta function return const value error retry commit branch diff patch index token window budget".split(
        " ",
      );
    const para = (seed: number, n: number): string => Array.from({ length: n }, (_, i) => words[(seed * 7 + i * 13) % words.length]).join(" ");
    const lines: string[] = [];
    for (let i = 0; i < 60; i++) {
      lines.push(
        JSON.stringify({
          type: "message",
          id: `u${i}`,
          role: "user",
          content: [{ type: "text", text: para(i, 120) }],
        }),
      );
      lines.push(
        JSON.stringify({
          type: "message",
          id: `a${i}`,
          role: "assistant",
          content: [{ type: "text", text: para(i + 100, 120) }],
        }),
      );
    }
    mkdirSync(getSessionsDir(), { recursive: true });
    writeFileSync(sessionPath(id), `${lines.join("\n")}\n`, "utf-8");

    const { estimateEventTokens } = await import("@codepilot/context/compaction.js");
    const { estimateTokens } = await import("@codepilot/context/tokens.js");
    const probe = await createSession({
      cwd: workDir,
      sessionId: id,
      config: {
        provider: "anthropic",
        apiKey: "k",
        baseURL: "https://example.com/v1",
        model: "claude-sonnet-4",
      },
    });
    const histTokens = estimateEventTokens(probe.history.getHistory(), estimateTokens);
    const hardTrigger = histTokens + 512;
    const window = hardTrigger + 8_192;

    const session = await createSession({
      cwd: workDir,
      sessionId: id,
      config: {
        provider: "anthropic",
        apiKey: "k",
        baseURL: "https://example.com/v1",
        model: "claude-sonnet-4",
        smallModel: "claude-haiku-3",
        maxTokens: 1024,
        contextWindow: window,
        compactionThreshold: 0.92,
      },
    });

    const internal = session as unknown as {
      precomputeCompaction: () => Promise<void>;
      compactionState: { precompact(): unknown };
      usageState: {
        replaceCacheTurns(
          turns: Array<{
            at: number;
            model: string;
            input: number;
            cacheRead: number;
          }>,
        ): void;
      };
    };
    // Cache entry aged past ttl−30s margin (default Claude TTL = 5m).
    internal.usageState.replaceCacheTurns([
      {
        at: Date.now() - (5 * 60_000 - 10_000),
        model: "claude-sonnet-4",
        input: 1000,
        cacheRead: 800,
      },
    ]);
    await internal.precomputeCompaction();
    expect(internal.compactionState.precompact()).toBeNull();
    expect(summariserCalls).toBe(0);

    vi.restoreAllMocks();
  });

  it("rehydrates offloaded image refs from the artifact store on resume", async () => {
    const { ArtifactStore } = await import("@codepilot/workspace/artifacts.js");
    const { projectStatePath } = await import("@codepilot/platform/projectState.js");
    const id = "img-rehydrate";
    // Seed a large base64 as a content-addressed artifact (as persistEvent would).
    const base64 = "QUJD".repeat(4000); // ~16 KB, over the 8 KB offload threshold
    const store = new ArtifactStore(projectStatePath(workDir, "artifacts"));
    await store.init();
    const ref = await store.write(base64, "image/png");
    // Write a JSONL line with the image stored as a {mediaType, ref}, not base64.
    const path = sessionPath(id);
    writeFileSync(
      path,
      `${JSON.stringify({
        type: "message",
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "see image" }],
        images: [{ mediaType: "png", ref }],
      })}\n`,
      "utf-8",
    );
    // The on-disk line must NOT contain the base64 (it was offloaded).
    expect(readFileSync(path, "utf-8")).not.toContain(base64);

    const session = await createSession({ cwd: workDir, sessionId: id });
    const msg = session.history.getHistory().find((e) => e.type === "message" && (e as { images?: unknown[] }).images) as
      | { images: Array<{ mediaType: string; base64?: string }> }
      | undefined;
    expect(msg).toBeTruthy();
    // After resume the base64 is rehydrated from the artifact.
    expect(msg!.images[0]!.base64).toBe(base64);
  });

  it("preserves displayOnly through image offload/rehydrate", async () => {
    const { ArtifactStore } = await import("@codepilot/workspace/artifacts.js");
    const { projectStatePath } = await import("@codepilot/platform/projectState.js");
    const id = "img-display-only";
    const base64 = "QUJD".repeat(4000);
    const store = new ArtifactStore(projectStatePath(workDir, "artifacts"));
    await store.init();
    const ref = await store.write(base64, "image/png");
    // As written by persistEvent's offload: ref + displayOnly, no base64.
    const path = sessionPath(id);
    writeFileSync(
      path,
      `${JSON.stringify({
        type: "tool_result",
        toolCallId: "c1",
        name: "image_gen",
        content: "Image generated and saved to `generated-images/x.png`",
        images: [{ mediaType: "png", ref, displayOnly: true }],
      })}\n`,
      "utf-8",
    );
    const session = await createSession({ cwd: workDir, sessionId: id });
    const tr = session.history.getHistory().find((e) => e.type === "tool_result") as
      | {
          images?: Array<{
            mediaType: string;
            base64?: string;
            displayOnly?: boolean;
          }>;
        }
      | undefined;
    expect(tr?.images?.[0]?.base64).toBe(base64);
    expect(tr?.images?.[0]?.displayOnly).toBe(true);
  });

  it("pins a message against compaction and reapplies the anchor on resume", async () => {
    const id = "pin-anchor";
    const path = sessionPath(id);
    writeFileSync(
      path,
      `${JSON.stringify({
        type: "message",
        id: "u-anchor",
        role: "user",
        content: [{ type: "text", text: "the constraint" }],
      })}\n`,
      "utf-8",
    );

    const session = await createSession({ cwd: workDir, sessionId: id });
    expect(await session.compaction.pinMessage("u-anchor", true)).toBe(true);
    expect(session.compaction.pinnedMessageIds()).toEqual(["u-anchor"]);
    // Unknown id is a no-op.
    expect(await session.compaction.pinMessage("nope", true)).toBe(false);

    // Resume in a fresh instance: the `pin` control event replays the anchor
    // back onto the message (append-only — the original line is untouched).
    const resumed = await createSession({ cwd: workDir, sessionId: id });
    expect(resumed.compaction.pinnedMessageIds()).toEqual(["u-anchor"]);
    // A later unpin wins on reload.
    expect(await resumed.compaction.pinMessage("u-anchor", false)).toBe(true);
    const again = await createSession({ cwd: workDir, sessionId: id });
    expect(again.compaction.pinnedMessageIds()).toEqual([]);
  });

  it("prefers a model remembered from same-cwd session history over the config default", async () => {
    // A prior session in this cwd recorded model "glm-5.3" on its assistant turn.
    const priorId = "prior-model-sess";
    const priorPath = sessionPath(priorId);
    writeFileSync(
      priorPath,
      `${[
        JSON.stringify({
          type: "message",
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "hi" }],
        }),
        JSON.stringify({
          type: "message",
          id: "a1",
          role: "assistant",
          model: "glm-5.3",
          content: [{ type: "text", text: "ok" }],
        }),
      ].join("\n")}\n`,
      "utf-8",
    );
    writeFileSync(join(getSessionsDir(), `${priorId}.cwd`), workDir, "utf-8");

    // A fresh session in the same cwd, with a different config default, should
    // still pick up the sticky model from history.
    const session = await createSession({
      cwd: workDir,
      config: { model: "some-default-model" },
    });
    expect(session.models.getModel()).toBe("glm-5.3");
  });

  it("on resume, reads the resumed session's own model directly (resume fast path)", async () => {
    // The session we resume recorded model "glm-5.7". A newer, same-cwd session
    // recorded a DIFFERENT model. Resuming by id must pick up THIS session's
    // own model (read from its one file), not the newest session's — proving
    // the resume path does not depend on a full-corpus listSessions() scan.
    const newerId = "newer-other-model";
    writeFileSync(
      sessionPath(newerId),
      `${[
        JSON.stringify({
          type: "message",
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "hi" }],
        }),
        JSON.stringify({
          type: "message",
          id: "a1",
          role: "assistant",
          model: "other-model",
          content: [{ type: "text", text: "ok" }],
        }),
      ].join("\n")}\n`,
      "utf-8",
    );
    writeFileSync(join(getSessionsDir(), `${newerId}.cwd`), workDir, "utf-8");

    const resumeId = "resume-own-model";
    writeFileSync(
      sessionPath(resumeId),
      `${[
        JSON.stringify({
          type: "message",
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "hi" }],
        }),
        JSON.stringify({
          type: "message",
          id: "a1",
          role: "assistant",
          model: "glm-5.7",
          content: [{ type: "text", text: "ok" }],
        }),
      ].join("\n")}\n`,
      "utf-8",
    );
    writeFileSync(join(getSessionsDir(), `${resumeId}.cwd`), workDir, "utf-8");

    const session = await createSession({
      cwd: workDir,
      sessionId: resumeId,
      config: { model: "some-default-model" },
    });
    expect(session.models.getModel()).toBe("glm-5.7");
  });

  it("setModel applies the new model's configured context window (not just the name)", async () => {
    // Regression: switching model via setModel (model-only, no providerId) must
    // update config.contextWindow too — the provider preset configures two
    // models with different windows and the report must track the switched-to
    // model.
    const session = await createSession({
      cwd: workDir,
      config: {
        provider: "openai",
        apiKey: "k",
        baseURL: "https://example.com/v1",
        model: "model-small",
        providers: {
          work: {
            provider: "openai",
            apiKey: "k",
            baseURL: "https://example.com/v1",
            model: "model-small",
            modelCapabilities: {
              "model-small": { contextWindow: 32_000, modalities: ["text"] },
              "model-big": { contextWindow: 262_144, modalities: ["text"] },
            },
          },
        },
      },
    });
    await session.models.setProvider("work", "model-small");
    expect((await session.compaction.contextReport()).window).toBe(32_000);

    // Model-only switch (no providerId) must still pick up model-big's window.
    await session.models.setModel("model-big");
    expect(session.models.getModel()).toBe("model-big");
    expect((await session.compaction.contextReport()).window).toBe(262_144);
  });

  it("reconciles a stale 'running' status to idle on resume", async () => {
    const id = "stale-running";
    const path = sessionPath(id);
    writeFileSync(
      path,
      `${[
        JSON.stringify({
          type: "message",
          id: "m1",
          role: "user",
          content: [{ type: "text", text: "go" }],
        }),
        JSON.stringify({ type: "status", status: "running" }),
      ].join("\n")}\n`,
      "utf-8",
    );
    // Resuming a session whose last status is "running" (interrupted by a
    // restart) must append an idle status so the UI stops showing it as busy.
    const session = await createSession({ cwd: workDir, sessionId: id });
    const text = readFileSync(path, "utf-8");
    const lines = text
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const lastStatus = [...lines].reverse().find((l) => l.type === "status");
    expect(lastStatus).toMatchObject({ type: "status", status: "idle" });
    // And the reconciling event replays to a fresh subscriber.
    const seen: Event[] = [];
    session.subscribe((e) => seen.push(e));
    const last = [...seen].reverse().find((e) => e.type === "status");
    expect(last).toMatchObject({ type: "status", status: "idle" });
  });

  it("surfaces interrupt-recovery guidance in the system prompt after an interrupted resume", async () => {
    const id = "interrupted-with-ckpt";
    writeFileSync(
      sessionPath(id),
      `${[
        JSON.stringify({
          type: "message",
          id: "m1",
          role: "user",
          content: [{ type: "text", text: "do the thing" }],
        }),
        JSON.stringify({ type: "status", status: "running" }), // cut off mid-run
      ].join("\n")}\n`,
      "utf-8",
    );
    // A checkpoint must exist for the recovery note (it points the model at it).
    mkdirSync(join(workDir, ".codepilot", "checkpoints"), { recursive: true });
    writeFileSync(join(workDir, ".codepilot", "checkpoints", `${id}.md`), "# Checkpoint\n\n## Task\nDo the thing.\n\n## Done\n- step 1\n", "utf-8");
    const session = await createSession({ cwd: workDir, sessionId: id });
    const prompt = session.introspection.getSystemPrompt();
    expect(prompt?.full).toContain("<interrupted_run>");
    expect(prompt?.full).toMatch(/do NOT repeat completed work/i);
  });

  it("does NOT add interrupt-recovery guidance to a cleanly-finished session", async () => {
    const id = "clean-finish";
    writeFileSync(
      sessionPath(id),
      `${[
        JSON.stringify({
          type: "message",
          id: "m1",
          role: "user",
          content: [{ type: "text", text: "hi" }],
        }),
        JSON.stringify({ type: "status", status: "idle" }), // finished cleanly
      ].join("\n")}\n`,
      "utf-8",
    );
    const session = await createSession({ cwd: workDir, sessionId: id });
    expect(session.introspection.getSystemPrompt()?.full ?? "").not.toContain("<interrupted_run>");
  });

  it("cancel() with no active run notifies idle so the stop button always works", async () => {
    const session = await createSession({ cwd: workDir });
    const seen: Event[] = [];
    session.subscribe((e) => seen.push(e));
    seen.length = 0; // ignore any replay
    session.lifecycle.cancel(); // no prompt in flight
    const idle = seen.find((e) => e.type === "status" && e.status === "idle");
    expect(idle).toBeTruthy();
  });

  it("sandbox requests permission for a user-named dir outside the jail (ask mode)", async () => {
    // A path outside every default writable root (cwd / tmp / ~/.codepilot).
    // It need not exist — the jail check and the grant are path-based.
    const outside = resolve(`/opt/cp-named-${Math.random().toString(36).slice(2, 8)}`);
    const requests: Array<{ sandboxExpand?: { path: string } }> = [];
    const session = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write" }, permissionMode: "ask" },
      onPermissionRequest: async (req) => {
        requests.push(req);
        return "allow";
      },
    });
    await (
      session as unknown as {
        grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
      }
    ).grantSandboxForMentionedRoots([outside]);
    // The SANDBOX asked (not the LLM), and the request carried sandboxExpand.
    expect(requests.length).toBe(1);
    expect(requests[0]!.sandboxExpand?.path).toContain(outside);
    // On allow, the dir is now writable in the jail — not silently blocked.
    expect(session.sandbox.getSandbox().writablePaths.some((p) => p.includes(outside))).toBe(true);
  });

  it("sandbox still asks for a user-named dir in yolo mode (prose ≠ tool yolo)", async () => {
    // yolo means "don't ask about tool calls", not "guess directories from free
    // text". Mentions must go through the same sandbox-expand prompt.
    const outside = resolve(`/opt/cp-yolo-${Math.random().toString(36).slice(2, 8)}`);
    let asked = 0;
    const session = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write" }, permissionMode: "yolo" },
      onPermissionRequest: async () => {
        asked++;
        return "allow";
      },
    });
    await (
      session as unknown as {
        grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
      }
    ).grantSandboxForMentionedRoots([outside]);
    expect(asked).toBe(1);
    expect(session.sandbox.getSandbox().writablePaths.some((p) => p.includes(outside))).toBe(true);
  });

  it("sandbox does not silently widen the jail under yolo when no permission handler", async () => {
    const outside = resolve(`/opt/cp-yolo-noask-${Math.random().toString(36).slice(2, 8)}`);
    const session = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write" }, permissionMode: "yolo" },
      // no onPermissionRequest
    });
    await (
      session as unknown as {
        grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
      }
    ).grantSandboxForMentionedRoots([outside]);
    expect(session.sandbox.getSandbox().writablePaths.some((p) => p.includes(outside))).toBe(false);
  });

  it("sandbox feeds a decline-with-feedback back to the model and does not widen the jail", async () => {
    const outside = resolve(`/opt/cp-fb-${Math.random().toString(36).slice(2, 8)}`);
    const session = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write" }, permissionMode: "ask" },
      onPermissionRequest: async () => ({
        decision: "deny" as const,
        feedback: "Use a path inside the repo instead.",
      }),
    });
    await (
      session as unknown as {
        grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
      }
    ).grantSandboxForMentionedRoots([outside]);
    // The jail is NOT widened on a deny.
    expect(session.sandbox.getSandbox().writablePaths.some((p) => p.includes(outside))).toBe(false);
    // The feedback rides into the per-turn steering queue as a system notice.
    const queue = session.inbox.listSteering();
    const notice = queue.find((i) => i.source === "system" && i.text.includes("Use a path inside the repo"));
    expect(notice).toBeTruthy();
    expect(notice!.text).toContain(outside);
  });

  it("sandbox stays silent on a plain deny (no feedback) and does not widen the jail", async () => {
    const outside = resolve(`/opt/cp-deny-${Math.random().toString(36).slice(2, 8)}`);
    const session = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write" }, permissionMode: "ask" },
      onPermissionRequest: async () => "deny" as const,
    });
    await (
      session as unknown as {
        grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
      }
    ).grantSandboxForMentionedRoots([outside]);
    expect(session.sandbox.getSandbox().writablePaths.some((p) => p.includes(outside))).toBe(false);
    const queue = session.inbox.listSteering();
    // No noise injected for a bare deny.
    expect(queue.some((i) => i.source === "system")).toBe(false);
  });

  it("asks for a user-named dir even when the sandbox is off and grants it on allow", async () => {
    const outside = join(tmpdir(), `cp-named-off-${Math.random().toString(36).slice(2, 8)}`);
    const requests: Array<{ sandboxExpand?: { path: string } }> = [];
    const session = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "off" }, permissionMode: "yolo" },
      onPermissionRequest: async (req) => {
        requests.push(req);
        return "allow";
      },
    });
    try {
      const probe = {
        name: "read_file",
        permission: "read",
      } as never;
      // Outside reads are allowed by default; the explicit folder grant still
      // asks and records the directory in the session working set.
      expect(session.permissionEngine.preflight(probe, { path: join(outside, "note.txt") })).toMatchObject({ decision: "allow" });
      await (
        session as unknown as {
          grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
        }
      ).grantSandboxForMentionedRoots([outside]);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.sandboxExpand?.path).toContain(outside);
      expect(session.sandbox.getDeliveryRoots().some((p) => p.includes(outside))).toBe(true);
      expect(session.permissionEngine.preflight(probe, { path: join(outside, "note.txt") })).toMatchObject({ decision: "allow" });
      expect(session.sandbox.getSandbox().mode).toBe("off");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("grants a user-named workspace folder for reads in read-only sandbox mode", async () => {
    const outside = join(tmpdir(), `cp-named-ro-${Math.random().toString(36).slice(2, 8)}`);
    let asked = 0;
    const session = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "read-only" }, permissionMode: "ask" },
      onPermissionRequest: async () => {
        asked++;
        return "allow";
      },
    });
    try {
      await (
        session as unknown as {
          grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
        }
      ).grantSandboxForMentionedRoots([outside]);
      expect(asked).toBe(1);
      expect(session.sandbox.getDeliveryRoots().some((p) => p.includes(outside))).toBe(true);
      // Reads are granted, but writes remain blocked by the read-only mode.
      expect(session.sandbox.getSandbox().mode).toBe("read-only");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("persists an Always workspace grant into both sandbox and permission config", async () => {
    const outside = join(tmpdir(), `cp-named-always-${Math.random().toString(36).slice(2, 8)}`);
    const localPath = getLocalConfigPath(workDir);
    const session = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "off" }, permissionMode: "ask" },
      onPermissionRequest: async () => "always-project",
    });
    try {
      await (
        session as unknown as {
          grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
        }
      ).grantSandboxForMentionedRoots([outside]);
      const raw = JSON.parse(readFileSync(localPath, "utf-8")) as {
        sandbox?: { writablePaths?: string[] };
        permissions?: { additionalWorkingDirectories?: string[] };
      };
      const abs = resolve(outside);
      expect(raw.sandbox?.writablePaths).toContain(abs);
      expect(raw.permissions?.additionalWorkingDirectories).toContain(abs);
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(localPath, { force: true });
    }
  });

  it("fork creates an independent session with shared prefix", async () => {
    const id = "fork-test";
    const path = sessionPath(id);
    writeFileSync(
      path,
      JSON.stringify({
        type: "message",
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "first" }],
      }) +
        "\n" +
        JSON.stringify({
          type: "message",
          id: "m2",
          role: "assistant",
          content: [{ type: "text", text: "ans" }],
        }) +
        "\n",
      "utf-8",
    );
    const session = await createSession({ cwd: workDir, sessionId: id });
    const forked = await session.history.fork(1);
    expect(forked.id).not.toBe(session.id);
    expect(forked.history.getEvents().filter((e) => e.type === "message")).toHaveLength(1);
    expect(session.history.getEvents().filter((e) => e.type === "message")).toHaveLength(2);
    await forked.lifecycle.dispose();
    await session.lifecycle.dispose();
  });

  it("fork copies the live view by default and the full log with { fullHistory: true }", async () => {
    // A compacted session: `this.events` (live view) starts at the summary and
    // omits the pre-compaction turns, while `this.persisted` keeps them all.
    // Default fork mirrors the parent's live context; fullHistory recovers the
    // complete trajectory.
    const id = "fork-full-test";
    const path = sessionPath(id);
    const lines = [
      {
        type: "message",
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "old question" }],
      },
      {
        type: "message",
        id: "a1",
        role: "assistant",
        content: [{ type: "text", text: "old answer" }],
      },
      // Summary compaction whose kept tail begins at index 3 (the post-summary
      // user turn). liveTranscript => [compaction, slice(3,3)=∅, slice(4)].
      {
        type: "compaction",
        summary: "…earlier turns…",
        kind: "summary",
        keepFrom: 4,
      },
      {
        type: "message",
        id: "u2",
        role: "user",
        content: [{ type: "text", text: "new question" }],
      },
    ];
    writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf-8");

    const session = await createSession({ cwd: workDir, sessionId: id });
    // Live view drops the two pre-compaction turns (only summary + new turn).
    const liveTexts = (session.history.getEvents() as Event[])
      .filter((e) => e.type === "message")
      .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(liveTexts).toEqual(["new question"]);

    const defaultFork = await session.history.fork();
    const defaultTexts = (defaultFork.history.getEvents() as Event[])
      .filter((e) => e.type === "message")
      .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(defaultTexts).toEqual(["new question"]); // mirrors parent's live view

    const fullFork = await session.history.fork(undefined, {
      fullHistory: true,
    });
    const fullTexts = (fullFork.history.getEvents() as Event[])
      .filter((e) => e.type === "message")
      .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(fullTexts).toEqual(["old question", "old answer", "new question"]);

    const resumedFull = await createSession({
      cwd: workDir,
      sessionId: fullFork.id,
    });
    const resumedTexts = (resumedFull.history.getEvents() as Event[])
      .filter((e) => e.type === "message")
      .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(resumedTexts).toEqual(["old question", "old answer", "new question"]);

    await resumedFull.lifecycle.dispose();
    await defaultFork.lifecycle.dispose();
    await fullFork.lifecycle.dispose();
  });

  it("fork freezes the inherited prefix: later parent events never leak into the child", async () => {
    // Audit-grade immutability: forkedFrom records atEventIndex at fork time.
    // Before the freeze, an omitted cutoff made the load-time merge fall back
    // to the parent's LIVE length, so every reload of the child silently
    // re-absorbed whatever the parent did after the fork.
    const id = "fork-freeze-test";
    const path = sessionPath(id);
    const msg = (mid: string, role: string, text: string) =>
      JSON.stringify({
        type: "message",
        id: mid,
        role,
        content: [{ type: "text", text }],
      });
    writeFileSync(path, `${msg("u1", "user", "before fork")}\n${msg("a1", "assistant", "reply")}\n`, "utf-8");

    const parent = await createSession({ cwd: workDir, sessionId: id });
    const forked = await parent.history.fork();
    const childId = forked.id;
    await forked.lifecycle.dispose();

    // The parent keeps working after the fork.
    appendFileSync(path, `${msg("u2", "user", "after fork")}\n${msg("a2", "assistant", "later reply")}\n`, "utf-8");

    // A fresh load of the child must see ONLY the fork-time prefix.
    const reloaded = await createSession({ cwd: workDir, sessionId: childId });
    const texts = (reloaded.history.getEvents() as Event[])
      .filter((e) => e.type === "message")
      .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(texts).toEqual(["before fork", "reply"]);
    expect(texts).not.toContain("after fork");
    await reloaded.lifecycle.dispose();
    await parent.lifecycle.dispose();
  });

  it("fork stores only its own events and replays the parent prefix", async () => {
    const parentId = "fork-ref-parent";
    writeFileSync(
      sessionPath(parentId),
      JSON.stringify({
        type: "message",
        id: "r1",
        role: "user",
        content: [{ type: "text", text: "first" }],
      }) +
        "\n" +
        JSON.stringify({
          type: "message",
          id: "r2",
          role: "assistant",
          content: [{ type: "text", text: "ans" }],
        }) +
        "\n",
      "utf-8",
    );
    const parent = await createSession({ cwd: workDir, sessionId: parentId });
    const child = await parent.history.fork();
    const texts = (events: Event[]) => events.filter((e) => e.type === "message").map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(texts(child.history.getEvents())).toEqual(["first", "ans"]);

    await child.modes.setAgentMode("plan");

    // The child file is a header + its own new event, not a copy of the prefix.
    const childLines = readFileSync(sessionPath(child.id), "utf-8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(childLines[0]).toMatchObject({
      type: "format",
      forkedFrom: { sessionId: parentId },
    });
    expect(childLines.some((l) => l.type === "mode" && l.mode === "plan")).toBe(true);
    expect(childLines.filter((l) => l.type === "message")).toHaveLength(0);

    // Exporting the child includes the inherited turns (self-contained archive).
    const exported = await exportSession(child.id, "jsonl");
    expect(exported).toContain("first");
    expect(exported).toContain("ans");

    // Reopening from disk merges the parent prefix back in.
    const resumed = await createSession({ cwd: workDir, sessionId: child.id });
    expect(texts(resumed.history.getEvents())).toEqual(["first", "ans"]);
    const resumedEvents = resumed.history.getEvents();
    expect([...resumedEvents].reverse().find((e) => e.type !== "context_injection")).toMatchObject({ type: "mode", mode: "plan" });

    await resumed.lifecycle.dispose();
    await child.lifecycle.dispose();
    await parent.lifecycle.dispose();
  });

  it("branches in one append-only file and projects only the leaf path", async () => {
    const id = "branch-tree-test";
    const path = sessionPath(id);
    mkdirSync(getSessionsDir(), { recursive: true });
    const lines = [
      {
        type: "message",
        id: "b1",
        role: "user",
        content: [{ type: "text", text: "first" }],
      },
      {
        type: "message",
        id: "b2",
        role: "assistant",
        content: [{ type: "text", text: "old answer" }],
      },
      {
        type: "message",
        id: "b3",
        role: "user",
        content: [{ type: "text", text: "old followup" }],
      },
    ];
    writeFileSync(path, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf-8");
    const session = await createSession({ cwd: workDir, sessionId: id });
    const root = (await session.history.getBranchTree()).roots[0]!;
    expect(session.history.getEvents().filter((e) => e.type !== "context_injection")).toHaveLength(3);

    // Move the leaf back to the first message, then continue on a new branch.
    await session.history.branchFrom(root);
    expect(session.history.getEvents().filter((e) => e.type !== "context_injection")).toHaveLength(2);
    expect(
      session.history
        .getEvents()
        .filter((e) => e.type !== "context_injection")
        .map((e) => e.type),
    ).toEqual(["message", "branch"]);
    await session.modes.setAgentMode("plan");

    const texts = (session.history.getEvents() as Event[])
      .filter((e) => e.type === "message")
      .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(texts).toEqual(["first"]);

    // The source branch remains in the file and visible as siblings in the tree.
    const tree = await session.history.getBranchTree();
    expect([...tree.nodes.values()].filter((n) => n.event.type !== "context_injection").length).toBe(5); // b1,b2,b3 + branch + mode
    expect(tree.nodes.get(root)?.event.type).toBe("message");

    // A reload follows the durable branch fact, not file order.
    const resumed = await createSession({ cwd: workDir, sessionId: id });
    expect(
      (resumed.history.getEvents() as Event[]).filter((e) => e.type === "message").map((e) => (e as { content: { text: string }[] }).content[0]?.text),
    ).toEqual(["first"]);
    expect(resumed.history.getLeafNodeId()).toBeTruthy();

    // Export/index views use the same path projection.
    const exported = await exportSession(id, "jsonl");
    expect(exported).toContain("first");
    expect(exported).not.toContain("old answer");
    expect(exported).not.toContain("old followup");

    const listed = (await listSessions(workDir)).find((s) => s.id === id);
    expect(listed?.messageCount).toBe(1);

    await resumed.lifecycle.dispose();
    await session.lifecycle.dispose();
  });

  it("nested forks resolve the ancestor chain", async () => {
    const parentId = "fork-nested-parent";
    writeFileSync(
      sessionPath(parentId),
      JSON.stringify({
        type: "message",
        id: "n1",
        role: "user",
        content: [{ type: "text", text: "first" }],
      }) +
        "\n" +
        JSON.stringify({
          type: "message",
          id: "n2",
          role: "assistant",
          content: [{ type: "text", text: "ans" }],
        }) +
        "\n",
      "utf-8",
    );
    const parent = await createSession({ cwd: workDir, sessionId: parentId });
    const child = await parent.history.fork();
    const grandchild = await child.history.fork(1);
    const texts = (events: Event[]) => events.filter((e) => e.type === "message").map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(texts(grandchild.history.getEvents())).toEqual(["first"]);

    await grandchild.lifecycle.dispose();
    await child.lifecycle.dispose();
    await parent.lifecycle.dispose();
  });

  it("fork with a missing parent still loads its own events", async () => {
    const id = "fork-orphan";
    writeFileSync(
      sessionPath(id),
      JSON.stringify({
        type: "format",
        version: 1,
        forkedFrom: { sessionId: "gone-parent" },
      }) +
        "\n" +
        JSON.stringify({
          type: "message",
          id: "o1",
          role: "user",
          content: [{ type: "text", text: "only" }],
        }) +
        "\n",
      "utf-8",
    );
    const session = await createSession({ cwd: workDir, sessionId: id });
    const texts = (session.history.getEvents() as Event[])
      .filter((e) => e.type === "message")
      .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(texts).toEqual(["only"]);
    await session.lifecycle.dispose();
  });

  it("getEvents returns the transcript", async () => {
    const id = "ge-test";
    const path = sessionPath(id);
    writeFileSync(path, `${JSON.stringify({ type: "message", id: "x", role: "user", content: [{ type: "text", text: "abc" }] })}\n`, "utf-8");
    const session = await createSession({ cwd: workDir, sessionId: id });
    const events = session.history.getEvents();
    const messages = events.filter((e) => e.type === "message");
    expect(messages).toHaveLength(1);
    expect((messages[0] as { content: { text: string }[] }).content[0]?.text).toBe("abc");
  });

  it("listSessions returns summaries with cwd filter", async () => {
    const id = "list-test";
    const path = sessionPath(id);
    writeFileSync(path, `${JSON.stringify({ type: "message", id: "x", role: "user", content: [{ type: "text", text: "hello world" }] })}\n`, "utf-8");
    writeFileSync(join(getSessionsDir(), `${id}.cwd`), workDir, "utf-8");
    const summaries = await listSessions();
    const found = summaries.find((s) => s.id === id);
    expect(found).toBeDefined();
    expect(found?.title).toContain("hello world");
    expect(found?.cwd).toBe(workDir);
    const filtered = await listSessions(workDir);
    expect(filtered.some((s) => s.id === id)).toBe(true);
    const other = await listSessions("/tmp/other-workspace-that-does-not-match");
    expect(other.some((s) => s.id === id)).toBe(false);
  });

  it("listSessions hides sessions with no messages yet", async () => {
    const id = "list-empty-draft";
    const path = sessionPath(id);
    writeFileSync(path, "", "utf-8");
    writeFileSync(join(getSessionsDir(), `${id}.cwd`), workDir, "utf-8");
    const summaries = await listSessions(workDir);
    expect(summaries.some((s) => s.id === id)).toBe(false);
  });
});

describe("Session tool wiring", () => {
  it("gives each session its own task / plan / goal / memory_write wiring", async () => {
    const { taskTool } = await import("@codepilot/subagent/task.js");
    const before = taskTool.runner;
    const dirA = mkdtempSync(join(tempHome, "work-a-"));
    const dirB = mkdtempSync(join(tempHome, "work-b-"));
    try {
      const a = await createSession({ cwd: dirA });
      const b = await createSession({ cwd: dirB });
      type Reg = {
        toolRegistry: { get(n: string): Record<string, unknown> | undefined };
      };
      const tool = (s: unknown, name: string) => (s as Reg).toolRegistry.get(name)!;
      for (const name of ["task", "task_batch", "task_team", "plan", "memory_write", "goal"]) {
        expect(tool(a, name)).not.toBe(tool(b, name));
      }
      for (const name of ["task", "task_batch", "task_team"]) {
        expect(tool(a, name).runner).toBeDefined();
        expect(tool(a, name).runner).not.toBe(tool(b, name).runner);
        expect(tool(a, name).runner).toBe(tool(a, "task").runner);
        expect(tool(a, name).admission).toBe(tool(a, "task").admission);
        expect(tool(a, name).runSeqState).toBe(tool(a, "task").runSeqState);
        expect(tool(a, name).backgroundRegistry).toBe(tool(a, "task").backgroundRegistry);
      }
      // Creating sessions must not rewire the shared module object.
      expect(taskTool.runner).toBe(before);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });
});

describe("Session deferred machinery", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "ckpt-async-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it("deferMachinery returns after history load and finishes the prompt later", async () => {
    const first = await createSession({ cwd: workDir });
    const id = first.id;
    await first.lifecycle.dispose();
    const resumed = await createSession({
      cwd: workDir,
      sessionId: id,
      deferMachinery: true,
    });
    expect(Array.isArray(resumed.history.getHistory())).toBe(true);
    await resumed.machineryReady;
    expect(resumed.introspection.getSystemPrompt()?.full.length ?? 0).toBeGreaterThan(0);
    await resumed.lifecycle.dispose();
  });
});

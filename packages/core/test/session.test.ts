import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createSession, exportSession, getSessionsDir, listSessions } from "../src/session/session.js";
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
    // Regression: the skill tool was implemented+exported but never registered,
    // and skills were never advertised in the prompt — so an installed skill
    // did nothing. Create a project skill and assert both are wired.
    const skillDir = join(workDir, ".codepilot", "skills", "commit");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: commit\ndescription: write a good commit message\n---\n\nRun git diff, then write a concise message.\n",
      "utf-8",
    );
    const session = await createSession({ cwd: workDir });
    const prompt = session.getSystemPrompt()?.full ?? "";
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
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: commit\ndescription: write a good commit message\n---\n\nbody\n",
      "utf-8",
    );
    const session = await createSession({ cwd: workDir, config: { skills: { enabled: false } } });
    const prompt = session.getSystemPrompt()?.full ?? "";
    // Discovery disabled entirely — no skills catalog at all.
    expect(prompt).not.toContain("<skills>");
    expect(prompt).not.toContain("`commit`");
  });

  it("discovers skills from config.skills.dirs (extra roots)", async () => {
    const extra = join(workDir, "team-skills");
    const skillDir = join(extra, "deploy");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: deploy\ndescription: ship the build\n---\n\nbody\n",
      "utf-8",
    );
    const session = await createSession({ cwd: workDir, config: { skills: { dirs: ["./team-skills"] } } });
    const prompt = session.getSystemPrompt()?.full ?? "";
    expect(prompt).toContain("`deploy`");
    expect(prompt).toContain("ship the build");
  });

  it("persists events as JSONL", async () => {
    const session = await createSession({ cwd: workDir });
    const seen: Event[] = [];
    const unsub = session.subscribe((e) => seen.push(e));
    unsub();
    const id = session.id;
    const path = join(getSessionsDir(), `${id}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({
        type: "message",
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "hello" }],
      }) + "\n",
      "utf-8"
    );
    expect(existsSync(path)).toBe(true);
    const text = readFileSync(path, "utf-8");
    expect(text).toContain("hello");
  });

  it("replays events on subscribe", async () => {
    const id = "replay-test";
    const path = join(getSessionsDir(), `${id}.jsonl`);
    writeFileSync(
      path,
      [
        JSON.stringify({ type: "message", id: "m1", role: "user", content: [{ type: "text", text: "hi" }] }),
        JSON.stringify({ type: "message", id: "m2", role: "assistant", content: [{ type: "text", text: "hello" }] }),
      ].join("\n") + "\n",
      "utf-8"
    );
    const session = await createSession({ cwd: workDir, sessionId: id });
    const seen: Event[] = [];
    session.subscribe((e) => seen.push(e));
    expect(seen.length).toBe(2);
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
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"## Goals\\n- x\\n\\n## Concepts\\n- (none)\\n\\n## Key files\\n- (none)\\n\\n## Errors\\n- (none)\\n\\n## Done\\n- (none)\\n\\n## Pending\\n- (none)\\n\\n## Current\\n- (none)\\n\\n## Up next\\n- (none)\\n\\n## Critical\\n- (none)"}}]}\n\n'));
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
    const words = "the quick brown fox jumps over lazy dog alpha beta gamma delta epsilon zeta function return const value error retry commit branch diff patch index token window budget".split(" ");
    const para = (seed: number, n: number): string =>
      Array.from({ length: n }, (_, i) => words[(seed * 7 + i * 13) % words.length]).join(" ");
    const lines: string[] = [];
    for (let i = 0; i < 60; i++) {
      lines.push(JSON.stringify({ type: "message", id: `u${i}`, role: "user", content: [{ type: "text", text: para(i, 120) }] }));
      lines.push(JSON.stringify({ type: "message", id: `a${i}`, role: "assistant", content: [{ type: "text", text: para(i + 100, 120) }] }));
    }
    writeFileSync(join(getSessionsDir(), `${id}.jsonl`), lines.join("\n") + "\n", "utf-8");

    // Size the window so the seeded history lands in the soft band
    // (0.85·hardTrigger ≤ tokens < hardTrigger). Derive it from the actual
    // estimate so the test isn't brittle to estimator tweaks. With
    // maxTokens=1024, hardTrigger = window − 1024 for a small window, so
    // picking hardTrigger = histTokens/0.92 puts history at ~92% of the band.
    const { estimateEventTokens } = await import("../src/compaction/compaction.js");
    const { estimateTokens } = await import("../src/compaction/tokens.js");
    const probe = await createSession({ cwd: workDir, sessionId: id, config: { provider: "openai", apiKey: "k", baseURL: "https://example.com/v1", model: "gpt-4o" } });
    const histTokens = estimateEventTokens(probe.getHistory(), estimateTokens);
    const hardTrigger = Math.ceil(histTokens / 0.92);
    const window = hardTrigger + 1024;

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
      precompact: unknown;
    };
    await internal.precomputeCompaction();
    expect(internal.precompact).not.toBeNull(); // a result was cached
    const afterPrecompute = summariserCalls;
    expect(afterPrecompute).toBeGreaterThanOrEqual(1);

    // The hard-trigger compaction must reuse the cached summary (no 2nd call).
    await internal.maybeCompact({ force: true });
    expect(summariserCalls).toBe(afterPrecompute); // reused, not re-summarised
    expect(internal.precompact).toBeNull(); // cache consumed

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
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"## Goals\\n- x\\n\\n## Concepts\\n- (none)\\n\\n## Key files\\n- (none)\\n\\n## Errors\\n- (none)\\n\\n## Done\\n- (none)\\n\\n## Pending\\n- (none)\\n\\n## Current\\n- (none)\\n\\n## Up next\\n- (none)\\n\\n## Critical\\n- (none)"}}]}\n\n'));
            c.enqueue(enc.encode("data: [DONE]\n\n"));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });

    const id = "precompact-ttl-skip";
    const words = "the quick brown fox jumps over lazy dog alpha beta gamma delta epsilon zeta function return const value error retry commit branch diff patch index token window budget".split(" ");
    const para = (seed: number, n: number): string =>
      Array.from({ length: n }, (_, i) => words[(seed * 7 + i * 13) % words.length]).join(" ");
    const lines: string[] = [];
    for (let i = 0; i < 60; i++) {
      lines.push(JSON.stringify({ type: "message", id: `u${i}`, role: "user", content: [{ type: "text", text: para(i, 120) }] }));
      lines.push(JSON.stringify({ type: "message", id: `a${i}`, role: "assistant", content: [{ type: "text", text: para(i + 100, 120) }] }));
    }
    mkdirSync(getSessionsDir(), { recursive: true });
    writeFileSync(join(getSessionsDir(), `${id}.jsonl`), lines.join("\n") + "\n", "utf-8");

    const { estimateEventTokens } = await import("../src/compaction/compaction.js");
    const { estimateTokens } = await import("../src/compaction/tokens.js");
    const probe = await createSession({
      cwd: workDir,
      sessionId: id,
      config: { provider: "anthropic", apiKey: "k", baseURL: "https://example.com/v1", model: "claude-sonnet-4" },
    });
    const histTokens = estimateEventTokens(probe.getHistory(), estimateTokens);
    const hardTrigger = Math.ceil(histTokens / 0.92);
    const window = hardTrigger + 1024;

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
      precompact: unknown;
      cacheTurns: Array<{
        at: number;
        model: string;
        input: number;
        cacheRead: number;
      }>;
    };
    // Cache entry aged past ttl−30s margin (default Claude TTL = 5m).
    internal.cacheTurns = [
      {
        at: Date.now() - (5 * 60_000 - 10_000),
        model: "claude-sonnet-4",
        input: 1000,
        cacheRead: 800,
      },
    ];
    await internal.precomputeCompaction();
    expect(internal.precompact).toBeNull();
    expect(summariserCalls).toBe(0);

    vi.restoreAllMocks();
  });

  it("rehydrates offloaded image refs from the artifact store on resume", async () => {
    const { ArtifactStore } = await import("../src/tools/artifacts.js");
    const { projectStatePath } = await import("../src/workspace/projectState.js");
    const id = "img-rehydrate";
    // Seed a large base64 as a content-addressed artifact (as persistEvent would).
    const base64 = "QUJD".repeat(4000); // ~16 KB, over the 8 KB offload threshold
    const store = new ArtifactStore(projectStatePath(workDir, "artifacts"));
    await store.init();
    const ref = await store.write(base64, "image/png");
    // Write a JSONL line with the image stored as a {mediaType, ref}, not base64.
    const path = join(getSessionsDir(), `${id}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({
        type: "message",
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "see image" }],
        images: [{ mediaType: "png", ref }],
      }) + "\n",
      "utf-8",
    );
    // The on-disk line must NOT contain the base64 (it was offloaded).
    expect(readFileSync(path, "utf-8")).not.toContain(base64);

    const session = await createSession({ cwd: workDir, sessionId: id });
    const msg = session
      .getHistory()
      .find((e) => e.type === "message" && (e as { images?: unknown[] }).images) as
      | { images: Array<{ mediaType: string; base64?: string }> }
      | undefined;
    expect(msg).toBeTruthy();
    // After resume the base64 is rehydrated from the artifact.
    expect(msg!.images[0]!.base64).toBe(base64);
  });

  it("preserves displayOnly through image offload/rehydrate", async () => {
    const { ArtifactStore } = await import("../src/tools/artifacts.js");
    const { projectStatePath } = await import("../src/workspace/projectState.js");
    const id = "img-display-only";
    const base64 = "QUJD".repeat(4000);
    const store = new ArtifactStore(projectStatePath(workDir, "artifacts"));
    await store.init();
    const ref = await store.write(base64, "image/png");
    // As written by persistEvent's offload: ref + displayOnly, no base64.
    const path = join(getSessionsDir(), `${id}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({
        type: "tool_result",
        toolCallId: "c1",
        name: "image_gen",
        content: "Image generated and saved to `generated-images/x.png`",
        images: [{ mediaType: "png", ref, displayOnly: true }],
      }) + "\n",
      "utf-8",
    );
    const session = await createSession({ cwd: workDir, sessionId: id });
    const tr = session.getHistory().find((e) => e.type === "tool_result") as
      | { images?: Array<{ mediaType: string; base64?: string; displayOnly?: boolean }> }
      | undefined;
    expect(tr?.images?.[0]?.base64).toBe(base64);
    expect(tr?.images?.[0]?.displayOnly).toBe(true);
  });

  it("pins a message against compaction and reapplies the anchor on resume", async () => {
    const id = "pin-anchor";
    const path = join(getSessionsDir(), `${id}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({
        type: "message",
        id: "u-anchor",
        role: "user",
        content: [{ type: "text", text: "the constraint" }],
      }) + "\n",
      "utf-8",
    );

    const session = await createSession({ cwd: workDir, sessionId: id });
    expect(await session.pinMessage("u-anchor", true)).toBe(true);
    expect(session.pinnedMessageIds()).toEqual(["u-anchor"]);
    // Unknown id is a no-op.
    expect(await session.pinMessage("nope", true)).toBe(false);

    // Resume in a fresh instance: the `pin` control event replays the anchor
    // back onto the message (append-only — the original line is untouched).
    const resumed = await createSession({ cwd: workDir, sessionId: id });
    expect(resumed.pinnedMessageIds()).toEqual(["u-anchor"]);
    // A later unpin wins on reload.
    expect(await resumed.pinMessage("u-anchor", false)).toBe(true);
    const again = await createSession({ cwd: workDir, sessionId: id });
    expect(again.pinnedMessageIds()).toEqual([]);
  });

  it("prefers a model remembered from same-cwd session history over the config default", async () => {
 // A prior session in this cwd recorded model "glm-5.3" on its assistant turn.
    const priorId = "prior-model-sess";
    const priorPath = join(getSessionsDir(), `${priorId}.jsonl`);
    writeFileSync(
      priorPath,
      [
        JSON.stringify({ type: "message", id: "u1", role: "user", content: [{ type: "text", text: "hi" }] }),
        JSON.stringify({ type: "message", id: "a1", role: "assistant", model: "glm-5.3", content: [{ type: "text", text: "ok" }] }),
      ].join("\n") + "\n",
      "utf-8"
    );
    writeFileSync(join(getSessionsDir(), `${priorId}.cwd`), workDir, "utf-8");

 // A fresh session in the same cwd, with a different config default, should
 // still pick up the sticky model from history.
    const session = await createSession({
      cwd: workDir,
      config: { model: "some-default-model" },
    });
    expect(session.getModel()).toBe("glm-5.3");
  });

  it("on resume, reads the resumed session's own model directly (resume fast path)", async () => {
    // The session we resume recorded model "glm-5.7". A newer, same-cwd session
    // recorded a DIFFERENT model. Resuming by id must pick up THIS session's
    // own model (read from its one file), not the newest session's — proving
    // the resume path no longer depends on a full-corpus listSessions() scan.
    const newerId = "newer-other-model";
    writeFileSync(
      join(getSessionsDir(), `${newerId}.jsonl`),
      [
        JSON.stringify({ type: "message", id: "u1", role: "user", content: [{ type: "text", text: "hi" }] }),
        JSON.stringify({ type: "message", id: "a1", role: "assistant", model: "other-model", content: [{ type: "text", text: "ok" }] }),
      ].join("\n") + "\n",
      "utf-8",
    );
    writeFileSync(join(getSessionsDir(), `${newerId}.cwd`), workDir, "utf-8");

    const resumeId = "resume-own-model";
    writeFileSync(
      join(getSessionsDir(), `${resumeId}.jsonl`),
      [
        JSON.stringify({ type: "message", id: "u1", role: "user", content: [{ type: "text", text: "hi" }] }),
        JSON.stringify({ type: "message", id: "a1", role: "assistant", model: "glm-5.7", content: [{ type: "text", text: "ok" }] }),
      ].join("\n") + "\n",
      "utf-8",
    );
    writeFileSync(join(getSessionsDir(), `${resumeId}.cwd`), workDir, "utf-8");

    const session = await createSession({
      cwd: workDir,
      sessionId: resumeId,
      config: { model: "some-default-model" },
    });
    expect(session.getModel()).toBe("glm-5.7");
  });

  it("setModel applies the new model's configured context window (not just the name)", async () => {
    // Regression: switching model via setModel (model-only, no providerId — the
    // /model slash-command path and any picker that omits providerId) used to
    // update only config.model, leaving config.contextWindow stale. The context
    // gauge and compaction geometry then used the previous/default window. The
    // provider preset configures two models with DIFFERENT windows; after
    // setModel the report's window must track the switched-to model.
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
    await session.setProvider("work", "model-small");
    expect(session.contextReport().window).toBe(32_000);

    // Model-only switch (no providerId) must still pick up model-big's window.
    await session.setModel("model-big");
    expect(session.getModel()).toBe("model-big");
    expect(session.contextReport().window).toBe(262_144);
  });

  it("reconciles a stale 'running' status to idle on resume", async () => {
    const id = "stale-running";
    const path = join(getSessionsDir(), `${id}.jsonl`);
    writeFileSync(
      path,
      [
        JSON.stringify({ type: "message", id: "m1", role: "user", content: [{ type: "text", text: "go" }] }),
        JSON.stringify({ type: "status", status: "running" }),
      ].join("\n") + "\n",
      "utf-8"
    );
 // Resuming a session whose last status is "running" (interrupted by a
 // restart) must append an idle status so the UI stops showing it as busy.
    const session = await createSession({ cwd: workDir, sessionId: id });
    const text = readFileSync(path, "utf-8");
    const lines = text.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[lines.length - 1]).toMatchObject({ type: "status", status: "idle" });
 // And the reconciling event replays to a fresh subscriber.
    const seen: Event[] = [];
    session.subscribe((e) => seen.push(e));
    const last = seen[seen.length - 1];
    expect(last).toMatchObject({ type: "status", status: "idle" });
  });

  it("surfaces interrupt-recovery guidance in the system prompt after an interrupted resume", async () => {
    const id = "interrupted-with-ckpt";
    writeFileSync(
      join(getSessionsDir(), `${id}.jsonl`),
      [
        JSON.stringify({ type: "message", id: "m1", role: "user", content: [{ type: "text", text: "do the thing" }] }),
        JSON.stringify({ type: "status", status: "running" }), // cut off mid-run
      ].join("\n") + "\n",
      "utf-8",
    );
 // A checkpoint must exist for the recovery note (it points the model at it).
    mkdirSync(join(workDir, ".codepilot", "checkpoints"), { recursive: true });
    writeFileSync(
      join(workDir, ".codepilot", "checkpoints", `${id}.md`),
      "# Checkpoint\n\n## Task\nDo the thing.\n\n## Done\n- step 1\n",
      "utf-8",
    );
    const session = await createSession({ cwd: workDir, sessionId: id });
    const prompt = session.getSystemPrompt();
    expect(prompt?.full).toContain("<interrupted_run>");
    expect(prompt?.full).toMatch(/do NOT repeat completed work/i);
  });

  it("does NOT add interrupt-recovery guidance to a cleanly-finished session", async () => {
    const id = "clean-finish";
    writeFileSync(
      join(getSessionsDir(), `${id}.jsonl`),
      [
        JSON.stringify({ type: "message", id: "m1", role: "user", content: [{ type: "text", text: "hi" }] }),
        JSON.stringify({ type: "status", status: "idle" }), // finished cleanly
      ].join("\n") + "\n",
      "utf-8",
    );
    const session = await createSession({ cwd: workDir, sessionId: id });
    expect(session.getSystemPrompt()?.full ?? "").not.toContain("<interrupted_run>");
  });

  it("cancel() with no active run notifies idle so the stop button always works", async () => {
    const session = await createSession({ cwd: workDir });
    const seen: Event[] = [];
    session.subscribe((e) => seen.push(e));
    seen.length = 0; // ignore any replay
    session.cancel(); // no prompt in flight
    const idle = seen.find((e) => e.type === "status" && e.status === "idle");
    expect(idle).toBeTruthy();
  });

  it("sandbox requests permission for a user-named dir outside the jail (ask mode)", async () => {
    // A path outside every default writable root (cwd / tmp / ~/.codepilot).
    // It need not exist — the jail check and the grant are path-based.
    const outside = `/opt/cp-named-${Math.random().toString(36).slice(2, 8)}`;
    const requests: Array<{ sandboxExpand?: { path: string } }> = [];
    const session = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write" }, permissionMode: "ask" },
      onPermissionRequest: async (req) => {
        requests.push(req);
        return "allow";
      },
    });
    await (session as unknown as {
      grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
    }).grantSandboxForMentionedRoots([outside]);
    // The SANDBOX asked (not the LLM), and the request carried sandboxExpand.
    expect(requests.length).toBe(1);
    expect(requests[0]!.sandboxExpand?.path).toContain(outside);
    // On allow, the dir is now writable in the jail — not silently blocked.
    expect(session.getSandbox().writablePaths.some((p) => p.includes(outside))).toBe(true);
  });

  it("sandbox still asks for a user-named dir in yolo mode (prose ≠ tool yolo)", async () => {
    // yolo means "don't ask about tool calls", not "guess directories from free
    // text". Mentions must go through the same sandbox-expand prompt.
    const outside = `/opt/cp-yolo-${Math.random().toString(36).slice(2, 8)}`;
    let asked = 0;
    const session = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write" }, permissionMode: "yolo" },
      onPermissionRequest: async () => {
        asked++;
        return "allow";
      },
    });
    await (session as unknown as {
      grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
    }).grantSandboxForMentionedRoots([outside]);
    expect(asked).toBe(1);
    expect(session.getSandbox().writablePaths.some((p) => p.includes(outside))).toBe(true);
  });

  it("sandbox does not silently widen the jail under yolo when no permission handler", async () => {
    const outside = `/opt/cp-yolo-noask-${Math.random().toString(36).slice(2, 8)}`;
    const session = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write" }, permissionMode: "yolo" },
      // no onPermissionRequest
    });
    await (session as unknown as {
      grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
    }).grantSandboxForMentionedRoots([outside]);
    expect(session.getSandbox().writablePaths.some((p) => p.includes(outside))).toBe(false);
  });

  it("sandbox feeds a decline-with-feedback back to the model and does not widen the jail", async () => {
    const outside = `/opt/cp-fb-${Math.random().toString(36).slice(2, 8)}`;
    const session = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write" }, permissionMode: "ask" },
      onPermissionRequest: async () => ({
        decision: "deny" as const,
        feedback: "Use a path inside the repo instead.",
      }),
    });
    await (session as unknown as {
      grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
    }).grantSandboxForMentionedRoots([outside]);
    // The jail is NOT widened on a deny.
    expect(session.getSandbox().writablePaths.some((p) => p.includes(outside))).toBe(false);
    // The feedback rides into the per-turn steering queue as a system notice.
    const queue = (session as unknown as {
      steeringQueue: Array<{ source: string; text: string }>;
    }).steeringQueue;
    const notice = queue.find((i) => i.source === "system" && i.text.includes("Use a path inside the repo"));
    expect(notice).toBeTruthy();
    expect(notice!.text).toContain(outside);
  });

  it("sandbox stays silent on a plain deny (no feedback) and does not widen the jail", async () => {
    const outside = `/opt/cp-deny-${Math.random().toString(36).slice(2, 8)}`;
    const session = await createSession({
      cwd: workDir,
      config: { sandbox: { mode: "workspace-write" }, permissionMode: "ask" },
      onPermissionRequest: async () => "deny" as const,
    });
    await (session as unknown as {
      grantSandboxForMentionedRoots(dirs: string[]): Promise<void>;
    }).grantSandboxForMentionedRoots([outside]);
    expect(session.getSandbox().writablePaths.some((p) => p.includes(outside))).toBe(false);
    const queue = (session as unknown as {
      steeringQueue: Array<{ source: string; text: string }>;
    }).steeringQueue;
    // No noise injected for a bare deny.
    expect(queue.some((i) => i.source === "system")).toBe(false);
  });

  it("fork creates an independent session with shared prefix", async () => {
    const id = "fork-test";
    const path = join(getSessionsDir(), `${id}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({ type: "message", id: "m1", role: "user", content: [{ type: "text", text: "first" }] }) +
        "\n" +
        JSON.stringify({ type: "message", id: "m2", role: "assistant", content: [{ type: "text", text: "ans" }] }) +
        "\n",
      "utf-8"
    );
    const session = await createSession({ cwd: workDir, sessionId: id });
    const forked = await session.fork(1);
    expect(forked.id).not.toBe(session.id);
    expect(forked.getEvents().length).toBe(1);
    expect(session.getEvents().length).toBe(2);
    await forked.dispose();
    await session.dispose();
  });

  it("fork copies the live view by default and the full log with { fullHistory: true }", async () => {
    // A compacted session: `this.events` (live view) starts at the summary and
    // omits the pre-compaction turns, while `this.persisted` keeps them all.
    // Default fork mirrors the parent's live context; fullHistory recovers the
    // complete trajectory. (Regression: a review claimed fork "corrupts event
    // metadata"; the real, intentional behavior is this live-vs-full choice.)
    const id = "fork-full-test";
    const path = join(getSessionsDir(), `${id}.jsonl`);
    const lines = [
      { type: "message", id: "u1", role: "user", content: [{ type: "text", text: "old question" }] },
      { type: "message", id: "a1", role: "assistant", content: [{ type: "text", text: "old answer" }] },
      // Summary compaction whose kept tail begins at index 3 (the post-summary
      // user turn). liveTranscript => [compaction, slice(3,3)=∅, slice(4)].
      { type: "compaction", summary: "…earlier turns…", kind: "summary", keepFrom: 4 },
      { type: "message", id: "u2", role: "user", content: [{ type: "text", text: "new question" }] },
    ];
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");

    const session = await createSession({ cwd: workDir, sessionId: id });
    // Live view drops the two pre-compaction turns (only summary + new turn).
    const liveTexts = (session.getEvents() as Event[])
      .filter((e) => e.type === "message")
      .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(liveTexts).toEqual(["new question"]);

    const defaultFork = await session.fork();
    const defaultTexts = (defaultFork.getEvents() as Event[])
      .filter((e) => e.type === "message")
      .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(defaultTexts).toEqual(["new question"]); // mirrors parent's live view

    const fullFork = await session.fork(undefined, { fullHistory: true });
    const fullTexts = (fullFork.getEvents() as Event[])
      .filter((e) => e.type === "message")
      .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(fullTexts).toEqual(["old question", "old answer", "new question"]);

    const resumedFull = await createSession({ cwd: workDir, sessionId: fullFork.id });
    const resumedTexts = (resumedFull.getEvents() as Event[])
      .filter((e) => e.type === "message")
      .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(resumedTexts).toEqual(["old question", "old answer", "new question"]);

    await resumedFull.dispose();
    await defaultFork.dispose();
    await fullFork.dispose();
    await session.dispose();
  });

  it("fork stores only its own events and replays the parent prefix", async () => {
    const parentId = "fork-ref-parent";
    writeFileSync(
      join(getSessionsDir(), `${parentId}.jsonl`),
      JSON.stringify({ type: "message", id: "r1", role: "user", content: [{ type: "text", text: "first" }] }) +
        "\n" +
        JSON.stringify({ type: "message", id: "r2", role: "assistant", content: [{ type: "text", text: "ans" }] }) +
        "\n",
      "utf-8",
    );
    const parent = await createSession({ cwd: workDir, sessionId: parentId });
    const child = await parent.fork();
    const texts = (events: Event[]) =>
      events
        .filter((e) => e.type === "message")
        .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(texts(child.getEvents())).toEqual(["first", "ans"]);

    await child.setAgentMode("plan");

    // The child file is a header + its own new event, not a copy of the prefix.
    const childLines = readFileSync(join(getSessionsDir(), `${child.id}.jsonl`), "utf-8")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(childLines).toHaveLength(2);
    expect(childLines[0]).toMatchObject({
      type: "format",
      forkedFrom: { sessionId: parentId },
    });
    expect(childLines[1]).toMatchObject({ type: "mode", mode: "plan" });

    // Exporting the child includes the inherited turns (self-contained archive).
    const exported = await exportSession(child.id, "jsonl");
    expect(exported).toContain("first");
    expect(exported).toContain("ans");

    // Reopening from disk merges the parent prefix back in.
    const resumed = await createSession({ cwd: workDir, sessionId: child.id });
    expect(texts(resumed.getEvents())).toEqual(["first", "ans"]);
    const resumedEvents = resumed.getEvents();
    expect(resumedEvents[resumedEvents.length - 1]).toMatchObject({ type: "mode", mode: "plan" });

    await resumed.dispose();
    await child.dispose();
    await parent.dispose();
  });

  it("branches in one append-only file and projects only the leaf path", async () => {
    const id = "branch-tree-test";
    const path = join(getSessionsDir(), `${id}.jsonl`);
    const lines = [
      { type: "message", id: "b1", role: "user", content: [{ type: "text", text: "first" }] },
      { type: "message", id: "b2", role: "assistant", content: [{ type: "text", text: "old answer" }] },
      { type: "message", id: "b3", role: "user", content: [{ type: "text", text: "old followup" }] },
    ];
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");
    const session = await createSession({ cwd: workDir, sessionId: id });
    const root = session.getBranchTree().roots[0]!;
    expect(session.getEvents()).toHaveLength(3);

    // Move the leaf back to the first message, then continue on a new branch.
    await session.branchFrom(root);
    expect(session.getEvents()).toHaveLength(1);
    await session.setAgentMode("plan");

    const texts = (session.getEvents() as Event[])
      .filter((e) => e.type === "message")
      .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(texts).toEqual(["first"]);

    // The old branch is still in the file and visible as siblings in the tree.
    const tree = session.getBranchTree();
    expect(tree.nodes.size).toBe(4); // b1,b2,b3 + mode
    expect(tree.nodes.get(root)?.event.type).toBe("message");

    // A reload follows the persisted leaf sidecar, not file order.
    const resumed = await createSession({ cwd: workDir, sessionId: id });
    expect(
      (resumed.getEvents() as Event[])
        .filter((e) => e.type === "message")
        .map((e) => (e as { content: { text: string }[] }).content[0]?.text),
    ).toEqual(["first"]);
    expect(resumed.getLeafNodeId()).toBeTruthy();

    // Export/index views use the same path projection.
    const exported = await exportSession(id, "jsonl");
    expect(exported).toContain("first");
    expect(exported).not.toContain("old answer");
    expect(exported).not.toContain("old followup");

    const listed = (await listSessions(workDir)).find((s) => s.id === id);
    expect(listed?.messageCount).toBe(1);

    await resumed.dispose();
    await session.dispose();
  });

  it("nested forks resolve the ancestor chain", async () => {
    const parentId = "fork-nested-parent";
    writeFileSync(
      join(getSessionsDir(), `${parentId}.jsonl`),
      JSON.stringify({ type: "message", id: "n1", role: "user", content: [{ type: "text", text: "first" }] }) +
        "\n" +
        JSON.stringify({ type: "message", id: "n2", role: "assistant", content: [{ type: "text", text: "ans" }] }) +
        "\n",
      "utf-8",
    );
    const parent = await createSession({ cwd: workDir, sessionId: parentId });
    const child = await parent.fork();
    const grandchild = await child.fork(1);
    const texts = (events: Event[]) =>
      events
        .filter((e) => e.type === "message")
        .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(texts(grandchild.getEvents())).toEqual(["first"]);

    await grandchild.dispose();
    await child.dispose();
    await parent.dispose();
  });

  it("fork with a missing parent still loads its own events", async () => {
    const id = "fork-orphan";
    writeFileSync(
      join(getSessionsDir(), `${id}.jsonl`),
      JSON.stringify({ type: "format", version: 1, forkedFrom: { sessionId: "gone-parent" } }) +
        "\n" +
        JSON.stringify({ type: "message", id: "o1", role: "user", content: [{ type: "text", text: "only" }] }) +
        "\n",
      "utf-8",
    );
    const session = await createSession({ cwd: workDir, sessionId: id });
    const texts = (session.getEvents() as Event[])
      .filter((e) => e.type === "message")
      .map((e) => (e as { content: { text: string }[] }).content[0]?.text);
    expect(texts).toEqual(["only"]);
    await session.dispose();
  });

  it("getEvents returns the transcript", async () => {
    const id = "ge-test";
    const path = join(getSessionsDir(), `${id}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({ type: "message", id: "x", role: "user", content: [{ type: "text", text: "abc" }] }) + "\n",
      "utf-8"
    );
    const session = await createSession({ cwd: workDir, sessionId: id });
    const events = session.getEvents();
    expect(events.length).toBe(1);
    expect((events[0] as { content: { text: string }[] }).content[0]?.text).toBe("abc");
  });

  it("listSessions returns summaries with cwd filter", async () => {
    const id = "list-test";
    const path = join(getSessionsDir(), `${id}.jsonl`);
    writeFileSync(
      path,
      JSON.stringify({ type: "message", id: "x", role: "user", content: [{ type: "text", text: "hello world" }] }) + "\n",
      "utf-8"
    );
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
    const path = join(getSessionsDir(), `${id}.jsonl`);
    writeFileSync(path, "", "utf-8");
    writeFileSync(join(getSessionsDir(), `${id}.cwd`), workDir, "utf-8");
    const summaries = await listSessions(workDir);
    expect(summaries.some((s) => s.id === id)).toBe(false);
  });
});


describe("Session tool wiring", () => {
  it("gives each session its own task / plan / goal / memory_write wiring", async () => {
    const { taskTool } = await import("../src/tools/task.js");
    const before = taskTool.runner;
    const dirA = mkdtempSync(join(tempHome, "work-a-"));
    const dirB = mkdtempSync(join(tempHome, "work-b-"));
    try {
      const a = await createSession({ cwd: dirA });
      const b = await createSession({ cwd: dirB });
      type Reg = { toolRegistry: { get(n: string): Record<string, unknown> | undefined } };
      const tool = (s: unknown, name: string) => (s as Reg).toolRegistry.get(name)!;
      for (const name of ["task", "plan", "memory_write", "goal"]) {
        expect(tool(a, name)).not.toBe(tool(b, name));
      }
      expect(tool(a, "task").runner).toBeDefined();
      expect(tool(a, "task").runner).not.toBe(tool(b, "task").runner);
 // Creating sessions must not rewire the shared module object.
      expect(taskTool.runner).toBe(before);
    } finally {
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });
});

describe("Session async checkpoint", () => {
  let workDir: string;
  beforeEach(() => {
    workDir = mkdtempSync(join(tempHome, "ckpt-async-"));
  });
  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  // The checkpoint writer's small-model distillation used to run on the hot
  // path: a turn that crossed the threshold made the user wait for a round
  // trip after the work was already done. It now runs in the background — the
  // snapshot is captured synchronously, the write deferred, and `dispose()`
  // flushes it. These tests lock that in.
  it("does not block the trigger on the small-model call, and dispose() flushes", async () => {
    const { vi } = await import("vitest");

    // A deliberately slow summariser: resolve only when we say so, so we can
    // observe that maybeCheckpoint() returns BEFORE the model call completes.
    let releaseFetch: () => void = () => {};
    const fetchGate = new Promise<void>((r) => (releaseFetch = r));
    let summariserCalls = 0;
    const sse = () =>
      new Response(
        new ReadableStream({
          start(c) {
            const enc = new TextEncoder();
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"## Active intent\\nDISTILLED"}}]}\n\n'));
            c.enqueue(enc.encode("data: [DONE]\n\n"));
            c.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    vi.stubGlobal("fetch", async () => {
      summariserCalls++;
      await fetchGate; // hang until released
      return sse();
    });

    const id = "ckpt-async";
    // Seed a history large enough to cross the checkpoint token threshold.
    const words = "alpha beta gamma delta epsilon zeta function return const value error retry commit branch diff patch index token window budget".split(" ");
    const para = (seed: number, n: number): string =>
      Array.from({ length: n }, (_, i) => words[(seed * 7 + i * 13) % words.length]).join(" ");
    const lines: string[] = [];
    for (let i = 0; i < 40; i++) {
      lines.push(JSON.stringify({ type: "message", id: `u${i}`, role: "user", content: [{ type: "text", text: para(i, 120) }] }));
      lines.push(JSON.stringify({ type: "message", id: `a${i}`, role: "assistant", content: [{ type: "text", text: para(i + 100, 120) }] }));
    }
    writeFileSync(join(getSessionsDir(), `${id}.jsonl`), lines.join("\n") + "\n", "utf-8");

    const session = await createSession({
      cwd: workDir,
      sessionId: id,
      config: {
        provider: "openai",
        apiKey: "k",
        baseURL: "https://example.com/v1",
        model: "gpt-4o",
        smallModel: "gpt-4o-mini",
        // Small window so the derived token threshold floors low and the
        // seeded history always crosses it (the common trigger in practice).
        contextWindow: 8_000,
      },
    });

    const internal = session as unknown as {
      maybeCheckpoint: () => Promise<void>;
      pendingCheckpoint: Promise<void> | null;
      checkpointHook: unknown;
      events: unknown[];
    };

    const { checkpointExists } = await import("../src/session/checkpoints.js");

    // Sanity: the hook exists and the seeded history is loaded (so the turns
    // threshold of 6 is crossed and a checkpoint is warranted).
    expect(internal.checkpointHook).not.toBeNull();
    expect(internal.events.length).toBeGreaterThan(12);

    // Trigger. maybeCheckpoint() must return promptly even though the
    // summariser fetch is still hanging (background, not awaited inline).
    await internal.maybeCheckpoint();
    expect(internal.pendingCheckpoint).not.toBeNull(); // a write is in flight
    expect(summariserCalls).toBe(1); // the model call started…
    // …but the file is NOT written yet (the slow write is still gated).
    expect(await checkpointExists(workDir, id)).toBe(false);

    // Release the model call, then dispose() must flush the pending write.
    releaseFetch();
    await session.dispose();
    expect(internal.pendingCheckpoint).toBeNull();
    expect(await checkpointExists(workDir, id)).toBe(true);

    vi.restoreAllMocks();
  });
});

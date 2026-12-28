import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Event } from "@codepilot/core";
import { cmdReplay, loadReplayEvents, runKeylessReplay } from "../src/cli/replay.js";

const sourceEvents = [
  {
    type: "message",
    role: "user",
    content: [{ type: "text", text: "read the greeting file" }],
  },
  {
    type: "message",
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: "call_read",
        name: "read_file",
        input: { path: "hello.ts" },
      },
    ],
  },
  {
    type: "tool_result",
    toolCallId: "call_read",
    name: "read_file",
    content: "export const greeting = 'Hello';\n",
    isError: false,
  },
  {
    type: "message",
    role: "assistant",
    content: [{ type: "text", text: "The greeting file already says Hello." }],
  },
] as Event[];

describe("codepilot replay", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function workspace(): string {
    const dir = mkdtempSync(join(tmpdir(), "cp-replay-test-"));
    dirs.push(dir);
    return dir;
  }

  it("loads a JSONL fixture, derives its script, and executes keylessly in an explicit workspace", async () => {
    const fixtureDir = workspace();
    const fixture = join(fixtureDir, "fixture.jsonl");
    writeFileSync(fixture, `${sourceEvents.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    const events = await loadReplayEvents(fixture);
    expect(events).toHaveLength(4);

    const runDir = workspace();
    writeFileSync(join(runDir, "hello.ts"), "export const greeting = 'Hello';\n", "utf8");
    const summary = await runKeylessReplay({ events, cwd: runDir });
    expect(summary.scriptEntries).toBe(2);
    expect(summary.providerCalls).toBe(2);
    expect(summary.scriptExhausted).toBe(true);
    expect(summary.finalText).toContain("already says Hello");
  }, 60_000);

  it("fixture mode replays recorded write results without running the write body", async () => {
    const writeEvents = [
      sourceEvents[0]!,
      {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_write",
            name: "write_file",
            input: { path: "created.txt", content: "bad" },
          },
        ],
      },
      {
        type: "tool_result",
        toolCallId: "call_write",
        name: "write_file",
        content: "write complete",
        isError: false,
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "The write is already recorded." }],
      },
    ] as Event[];
    const runDir = workspace();
    const summary = await runKeylessReplay({
      events: writeEvents,
      cwd: runDir,
      toolMode: "fixture",
    });
    expect(summary.providerCalls).toBe(2);
    expect(summary.finalText).toContain("already recorded");
    expect(existsSync(join(runDir, "created.txt"))).toBe(false);
  }, 60_000);

  it("inspects replayed provider requests and exports only wire-visible fields", async () => {
    const runDir = workspace();
    writeFileSync(join(runDir, "hello.ts"), "export const greeting = 'Hello';\n", "utf8");
    const eventsWithRequestRows = [
      ...sourceEvents,
      {
        type: "request",
        startedAt: 1,
        finishedAt: 2,
        durationMs: 1,
        ok: true,
        inputFingerprint: "original-fingerprint-a",
      },
      {
        type: "request",
        startedAt: 3,
        finishedAt: 4,
        durationMs: 1,
        ok: true,
        inputFingerprint: "original-fingerprint-b",
      },
    ] as Event[];

    const summary = await runKeylessReplay({
      events: eventsWithRequestRows,
      cwd: runDir,
      inspectRequests: true,
      includeRequestWire: true,
      reconstructAnthropicCache: true,
    });
    expect(summary.requestInspections).toHaveLength(2);
    expect(summary.requestInspections?.map((r) => r.fingerprintStatus)).toEqual(["drift", "drift"]);
    expect(summary.requestInspections?.[0]?.shape.messageCount).toBeGreaterThan(0);
    expect(summary.requestInspections?.[0]?.shape.toolCount).toBeGreaterThan(0);
    expect(summary.requestInspections?.[0]?.presentWireKeys).toContain("messages");
    expect(summary.requestInspections?.[0]?.presentWireKeys).not.toContain("signal");
    expect(summary.requestInspections?.[0]?.presentHostOnlyKeys).toContain("signal");
    expect(summary.requestInspections?.[0]?.anthropicCacheBreakpoints?.cap).toBe(4);
    expect(summary.requestInspections?.[0]?.anthropicCacheBreakpoints?.count).toBeGreaterThan(0);

    expect(summary.requestExport?.version).toBe(1);
    expect(summary.requestExport?.requests).toHaveLength(2);
    const firstWire = summary.requestExport?.requests[0]?.wire;
    expect(firstWire?.messages?.length).toBeGreaterThan(0);
    expect(firstWire?.tools?.length).toBeGreaterThan(0);
    expect(firstWire).not.toHaveProperty("signal");
    expect(firstWire).not.toHaveProperty("onRetry");
    expect(firstWire).not.toHaveProperty("onRateLimit");
  }, 60_000);

  it("--requests-out writes the reconstructed provider-request export", async () => {
    const fixtureDir = workspace();
    const fixture = join(fixtureDir, "fixture.jsonl");
    writeFileSync(fixture, `${sourceEvents.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    const runDir = workspace();
    writeFileSync(join(runDir, "hello.ts"), "export const greeting = 'Hello';\n", "utf8");
    const outPath = join(fixtureDir, "requests.json");
    const stdout: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(
        await cmdReplay([fixture], {
          execute: true,
          cwd: runDir,
          "requests-out": outPath,
          "anthropic-cache": true,
        }),
      ).toBe(0);
    } finally {
      process.stdout.write = original;
    }
    const exported = JSON.parse(readFileSync(outPath, "utf8")) as {
      version: number;
      requests: Array<{
        fingerprintStatus: string;
        anthropicCacheBreakpoints?: { cap: number; count: number };
        wire: Record<string, unknown>;
      }>;
    };
    expect(exported.version).toBe(1);
    expect(exported.requests).toHaveLength(2);
    expect(exported.requests[0]?.fingerprintStatus).toBe("missing-original");
    expect(exported.requests[0]?.wire.messages).toBeDefined();
    expect(exported.requests[0]?.wire.signal).toBeUndefined();
    expect(exported.requests[0]?.anthropicCacheBreakpoints?.cap).toBe(4);
    expect(stdout.join("")).toContain('"providerCalls": 2');
  }, 60_000);

  it("inspects durable request-input manifests offline without executing a replay", async () => {
    const fixtureDir = workspace();
    const artifactDir = join(fixtureDir, "artifacts");
    mkdirSync(artifactDir, { recursive: true });
    const writeArtifact = (value: unknown): string => {
      const text = JSON.stringify(value);
      const hash = createHash("sha256").update(text).digest("hex");
      writeFileSync(join(artifactDir, `${hash}.txt`), text, "utf8");
      return `art_${hash}`;
    };
    const controlsRef = writeArtifact({
      version: 1,
      kind: "request-controls",
      controls: { model: "offline-mock", maxTokens: 128 },
    });
    const systemRef = writeArtifact({
      version: 1,
      kind: "system-prompt",
      systemPrompt: "offline system",
      systemPromptBlocks: ["offline system"],
    });
    const events = [
      sourceEvents[0]!,
      {
        type: "request_input",
        inputFingerprint: "original-offline-fingerprint",
        wireMessagesHash: "wire-hash",
        baseMessagesHash: "base-hash",
        systemPromptHash: "system-hash",
        controlsHash: "controls-hash",
        systemPromptArtifactRef: systemRef,
        controlsArtifactRef: controlsRef,
        contextTransform: "absent",
        runtimeContext: "absent",
        trailingUser: "absent",
        nativePrefixState: "absent",
        providerOnlyTrailingCount: 0,
        messageCount: 1,
        toolCount: 0,
        systemPromptBlockCount: 1,
      },
      ...sourceEvents.slice(1),
    ] as Event[];
    const fixture = join(fixtureDir, "fixture.jsonl");
    writeFileSync(fixture, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    const outPath = join(fixtureDir, "offline-requests.json");
    const stdout: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(
        await cmdReplay([fixture], {
          "requests-out": outPath,
          "artifact-store": artifactDir,
        }),
      ).toBe(0);
    } finally {
      process.stdout.write = original;
    }
    expect(stdout.join("")).toContain('"mode": "offline-request-reconstruction"');
    const exported = JSON.parse(readFileSync(outPath, "utf8")) as {
      source: string;
      requests: Array<{
        status: string;
        channels: Record<string, { status: string }>;
        wire?: { model?: string; maxTokens?: number; systemPrompt?: string };
      }>;
    };
    expect(exported.source).toBe("offline-request-input-manifests");
    expect(exported.requests).toHaveLength(1);
    expect(exported.requests[0]?.status).toBe("partial");
    expect(exported.requests[0]?.channels.controls.status).toBe("exact-artifact");
    expect(exported.requests[0]?.channels.systemPrompt.status).toBe("exact-artifact");
    expect(exported.requests[0]?.wire?.model).toBe("offline-mock");
    expect(exported.requests[0]?.wire?.maxTokens).toBe(128);
    expect(exported.requests[0]?.wire?.systemPrompt).toBe("offline system");
  });

  it("--execute refuses to run tools without an explicit workspace", async () => {
    const fixtureDir = workspace();
    const fixture = join(fixtureDir, "fixture.jsonl");
    writeFileSync(fixture, `${sourceEvents.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    const chunks: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(await cmdReplay([fixture], { execute: true })).toBe(2);
    } finally {
      process.stderr.write = original;
    }
    expect(chunks.join("")).toContain("requires --cwd DIR");
  });
});

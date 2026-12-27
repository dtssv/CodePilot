// Acceptance: every adapter surfaces deliberately-truncated tool-input JSON as
// the typed unparsed sentinel (or its wire-format equivalent) — never as a
// silent `{}` and never as a crash. The sentinel is what the loop's
// malformed-call correction path keys on, so this file pins the boundary each
// adapter owes it. fetch is stubbed; no real API calls.

import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "../src/anthropic.js";
import { OpenAIProvider } from "../src/openai.js";
import { CopilotProvider } from "../src/copilot.js";
import { GeminiProvider } from "../src/gemini.js";
import { readUnparsedInput } from "@codepilot/contracts/unparsedInput.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";

function sseResponse(frames: string[]): Response {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < frames.length) {
        controller.enqueue(enc.encode(frames[i]!));
        i++;
      } else {
        controller.close();
      }
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of stream) out.push(ev);
  return out;
}

function toolCallOf(events: StreamEvent[]) {
  const ev = events.find((e) => e.kind === "tool_call");
  return ev?.kind === "tool_call" ? ev.toolCall : undefined;
}

const MESSAGES = [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }];
const TRUNCATED = '{"path": "src/main.ts", "conten';

describe("truncated tool-input JSON: covers each adapter", () => {
  afterEach(() => vi.restoreAllMocks());

  it("anthropic: partial input_json accumulates into the typed unparsed sentinel", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: {} } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: "toolu_1",
            name: "write_file",
          },
        })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: TRUNCATED },
        })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ]),
    );
    const p = new AnthropicProvider({ apiKey: "k" });
    const events = await collect(p.stream({ model: "claude-sonnet-4-5", messages: MESSAGES }));
    const tc = toolCallOf(events);
    expect(tc?.name).toBe("write_file");
    // Never silently `{}`: the raw fragment survives for the correction path.
    expect(readUnparsedInput(tc?.input)).toBe(TRUNCATED);
  });

  it("openai: truncated accumulated arguments become the typed unparsed sentinel", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    function: { name: "write_file", arguments: TRUNCATED },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]),
    );
    const p = new OpenAIProvider({ apiKey: "k" });
    const events = await collect(p.stream({ model: "gpt-4o", messages: MESSAGES }));
    const tc = toolCallOf(events);
    expect(tc?.name).toBe("write_file");
    expect(readUnparsedInput(tc?.input)).toBe(TRUNCATED);
  });

  it("copilot: the delegated openai wire path keeps the same sentinel contract", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      // First call is the GitHub→Copilot token exchange; answer it with a
      // token so the inner openai-dialect stream reaches the same stub.
      if (String(url).includes("copilot") && !String(url).includes("chat/completions")) {
        return new Response(
          JSON.stringify({
            token: "ct",
            expires_at: Math.floor(Date.now() / 1000) + 3600,
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return sseResponse([
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    function: { name: "write_file", arguments: TRUNCATED },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    });
    const p = new CopilotProvider({ githubToken: "tok" });
    const events = await collect(p.stream({ model: "gpt-4o", messages: MESSAGES }));
    const tc = toolCallOf(events);
    expect(tc?.name).toBe("write_file");
    expect(readUnparsedInput(tc?.input)).toBe(TRUNCATED);
  });

  it("gemini: wire-level truncation drops the frame without crashing; well-formed calls still parse", async () => {
    // Gemini's wire carries args as pre-parsed objects, so client-side string
    // accumulation does not exist: truncation corrupts the whole frame, which
    // the adapter must skip — while later well-formed frames still deliver.
    const goodCall = {
      candidates: [
        {
          content: {
            parts: [{ functionCall: { name: "read_file", args: { path: "a.ts" } } }],
          },
          finishReason: "STOP",
        },
      ],
    };
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        // A truncated frame: invalid JSON mid-payload — must be skipped, not thrown.
        `data: {"candidates": [{"content": {"parts": [{"functionCall": {"name": "write_file", "args": {"pa\n\n`,
        `data: ${JSON.stringify(goodCall)}\n\n`,
      ]),
    );
    const p = new GeminiProvider({ apiKey: "k" });
    const events = await collect(p.stream({ model: "gemini-2.5-flash", messages: MESSAGES }));
    const tc = toolCallOf(events);
    // The corrupt frame vanishes (no half-parsed tool call ever reaches the loop)…
    expect(events.filter((e) => e.kind === "tool_call")).toHaveLength(1);
    // …and the well-formed call after it is delivered intact.
    expect(tc?.name).toBe("read_file");
    expect(tc?.input).toEqual({ path: "a.ts" });
    expect(readUnparsedInput(tc?.input)).toBeNull();
  });

  it("gemini: a functionCall without args degrades to an empty object, never a crash", async () => {
    vi.stubGlobal("fetch", async () =>
      sseResponse([
        `data: ${JSON.stringify({
          candidates: [
            {
              content: { parts: [{ functionCall: { name: "list_dir" } }] },
              finishReason: "STOP",
            },
          ],
        })}\n\n`,
      ]),
    );
    const p = new GeminiProvider({ apiKey: "k" });
    const events = await collect(p.stream({ model: "gemini-2.5-flash", messages: MESSAGES }));
    const tc = toolCallOf(events);
    expect(tc?.name).toBe("list_dir");
    expect(tc?.input).toEqual({});
  });
});

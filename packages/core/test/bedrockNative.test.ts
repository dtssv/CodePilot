// Bedrock native Messages API: event-stream decoder + AnthropicProvider wiring.

import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicProvider } from "@codepilot/providers/anthropic.js";
import { parseAwsEventStream } from "@codepilot/providers/awsEventStream.js";
import { resetAwsCredentialCache } from "@codepilot/providers/awsSigV4.js";
import { StreamTruncatedError } from "@codepilot/providers/sse.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";

function header(name: string, value: string): Buffer {
  const nameBuf = Buffer.from(name);
  const valueBuf = Buffer.from(value);
  const out = Buffer.alloc(1 + nameBuf.length + 1 + 2 + valueBuf.length);
  let offset = 0;
  out.writeUInt8(nameBuf.length, offset);
  offset += 1;
  nameBuf.copy(out, offset);
  offset += nameBuf.length;
  out.writeUInt8(7, offset); // string
  offset += 1;
  out.writeUInt16BE(valueBuf.length, offset);
  offset += 2;
  valueBuf.copy(out, offset);
  return out;
}

function eventFrame(payload: Record<string, unknown>): Buffer {
  const headers = Buffer.concat([
    header(":event-type", "chunk"),
    header(":content-type", "application/json"),
    header(":message-type", "event"),
  ]);
  const body = Buffer.from(JSON.stringify(payload));
  const total = 16 + headers.length + body.length;
  const prelude = Buffer.alloc(12);
  prelude.writeUInt32BE(total, 0);
  prelude.writeUInt32BE(headers.length, 4);
  return Buffer.concat([prelude, headers, body, Buffer.alloc(4)]);
}

function chunk(event: Record<string, unknown>): Buffer {
  return eventFrame({ bytes: Buffer.from(JSON.stringify(event)).toString("base64") });
}

function bodyOf(...frames: Buffer[]): ReadableStream<Uint8Array> {
  const all = Buffer.concat(frames);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(all);
      controller.close();
    },
  });
}

async function collect(stream: AsyncIterable<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for await (const event of stream) out.push(event);
  return out;
}

async function drain(stream: AsyncIterable<StreamEvent>): Promise<void> {
  for await (const _ of stream) { /* drain */ }
}

const EVENTS = [
  { type: "message_start", message: { usage: { input_tokens: 3 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
  { type: "message_stop" },
];

describe("AWS event stream", () => {
  it("decodes Bedrock base64 chunk payloads", async () => {
    const events = await collect(parseAwsEventStream(bodyOf(...EVENTS.map(chunk))));
    expect(events.map((e) => e.type)).toEqual(EVENTS.map((e) => e.type));
    expect(events[2]).toMatchObject({ delta: { text: "ok" } });
  });

  it("rejects a truncated frame", async () => {
    const frame = chunk(EVENTS[0]!);
    await expect(collect(parseAwsEventStream(bodyOf(frame.subarray(0, frame.length - 3))))).rejects.toBeInstanceOf(
      StreamTruncatedError,
    );
  });
});

describe("Bedrock native Messages provider", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetAwsCredentialCache();
  });

  it("uses invoke-with-response-stream, body version and SigV4", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
    let url = "";
    let body: Record<string, unknown> = {};
    let headers: Headers | undefined;
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      url = input;
      body = JSON.parse(init.body as string);
      headers = new Headers(init.headers);
      return new Response(bodyOf(...EVENTS.map(chunk)), { status: 200 });
    });
    const provider = new AnthropicProvider({
      baseURL: "https://bedrock-runtime.us-east-1.amazonaws.com",
      bedrock: { region: "us-east-1" },
      defaultModel: "claude-sonnet-4-5@20250929",
    });
    await drain(
      provider.stream({
        model: "claude-sonnet-4-5@20250929",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(url).toBe(
      "https://bedrock-runtime.us-east-1.amazonaws.com/model/claude-sonnet-4-5@20250929/invoke-with-response-stream",
    );
    expect(body.model).toBeUndefined();
    expect(body.stream).toBeUndefined();
    expect(body.anthropic_version).toBe("bedrock-2023-05-31");
    expect(headers?.get("authorization")).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/bedrock\/aws4_request/,
    );
    expect(headers?.get("x-api-key")).toBeNull();
  });
});

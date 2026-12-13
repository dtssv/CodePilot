// AWS SigV4: published IAM vector + Bedrock OpenAI-compatible request wiring.

import { afterEach, describe, expect, it, vi } from "vitest";

import { createAwsSigV4Fetch, resetAwsCredentialCache, signAwsRequest } from "@codepilot/providers/awsSigV4.js";
import { buildSingleProvider } from "@codepilot/providers/sessionProviders.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";

function sseResponse(): Response {
  const frames = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ];
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < frames.length) controller.enqueue(enc.encode(frames[i++]!));
      else controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function drain(stream: AsyncIterable<StreamEvent>): Promise<void> {
  for await (const _ of stream) { /* drain */ }
}

describe("AWS SigV4", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetAwsCredentialCache();
  });

  it("matches the published IAM ListUsers signature vector", () => {
    const headers = signAwsRequest({
      url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
      method: "GET",
      headers: new Headers({
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      }),
      body: "",
      region: "us-east-1",
      service: "iam",
      credentials: {
        accessKeyId: "AKIDEXAMPLE",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
      },
      now: new Date("2015-08-30T12:36:00Z"),
    });
    expect(headers.get("authorization")).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, " +
        "SignedHeaders=content-type;host;x-amz-date, " +
        "Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7",
    );
  });

  it("signs Bedrock requests from environment credentials", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
    let seen: Headers | undefined;
    vi.stubGlobal("fetch", async (_input: string, init: RequestInit) => {
      seen = new Headers(init.headers);
      return new Response("ok", { status: 200 });
    });
    const signedFetch = createAwsSigV4Fetch({ region: "us-east-1" });
    await signedFetch("https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(seen?.get("authorization")).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/bedrock\/aws4_request/,
    );
    expect(seen?.get("x-amz-date")).toMatch(/^\d{8}T\d{6}Z$/);
    expect(seen?.get("x-amz-content-sha256")).toBeNull();
  });

  it("wires provider: bedrock to the default regional endpoint", async () => {
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIDEXAMPLE");
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", "secret");
    vi.stubEnv("AWS_REGION", "eu-central-1");
    let url = "";
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      url = input;
      expect(new Headers(init.headers).get("authorization")).toContain("/eu-central-1/bedrock/");
      return sseResponse();
    });
    const provider = buildSingleProvider({
      provider: "bedrock",
      model: "anthropic.claude-sonnet-4-5-20250929-v1:0",
    });
    await drain(
      provider.stream({
        model: "anthropic.claude-sonnet-4-5-20250929-v1:0",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    );
    expect(url).toBe(
      "https://bedrock-runtime.eu-central-1.amazonaws.com/openai/v1/chat/completions",
    );
  });
});

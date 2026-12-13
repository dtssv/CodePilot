// Opt-in cloud smoke tests. Skipped unless CODEPILOT_LIVE_CLOUD=1 and the
// relevant credentials/project env are present. Kept out of the normal suite
// because CI has no cloud credentials and the sandbox blocks egress.
//
//   CODEPILOT_LIVE_CLOUD=1 \
//   GOOGLE_VERTEX_PROJECT=my-project GOOGLE_VERTEX_REGION=us-central1 \
//   AWS_REGION=<region> BEDROCK_CLAUDE_MODEL=<bedrock-model-id> \
//   corepack pnpm --filter @codepilot/core test -- cloudProviders.live

import { describe, expect, it } from "vitest";

import { AnthropicProvider } from "@codepilot/providers/anthropic.js";
import { GeminiProvider } from "@codepilot/providers/gemini.js";
import type { StreamEvent } from "@codepilot/contracts/chatProvider.js";

const live = process.env.CODEPILOT_LIVE_CLOUD === "1";
const project = process.env.GOOGLE_VERTEX_PROJECT;
const region = process.env.GOOGLE_VERTEX_REGION;
const vertexBase = project && region
  ? `https://${region}-aiplatform.googleapis.com/v1/projects/${project}/locations/${region}/publishers`
  : undefined;

async function text(stream: AsyncIterable<StreamEvent>): Promise<string> {
  let out = "";
  for await (const event of stream) {
    if (event.kind === "text_delta") out += event.text;
    if (event.kind === "error") throw new Error(event.message);
  }
  return out;
}

describe.skipIf(!live)("live cloud providers", () => {
  it.skipIf(!vertexBase || !process.env.VERTEX_CLAUDE_MODEL)(
    "Vertex Claude streams a reply",
    { timeout: 60_000 },
    async () => {
      const model = process.env.VERTEX_CLAUDE_MODEL!;
      const provider = new AnthropicProvider({
        baseURL: `${vertexBase}/anthropic/models`,
        defaultModel: model,
      });
      const reply = await text(
        provider.stream({
          model,
          messages: [{ role: "user", content: [{ type: "text", text: "Reply with exactly: ok" }] }],
          maxTokens: 16,
        }),
      );
      expect(reply.toLowerCase()).toContain("ok");
    },
  );

  it.skipIf(!vertexBase || !process.env.VERTEX_GEMINI_MODEL)(
    "Vertex Gemini streams a reply",
    { timeout: 60_000 },
    async () => {
      const model = process.env.VERTEX_GEMINI_MODEL!;
      const provider = new GeminiProvider({
        baseURL: `${vertexBase}/google/models`,
        defaultModel: model,
      });
      const reply = await text(
        provider.stream({
          model,
          messages: [{ role: "user", content: [{ type: "text", text: "Reply with exactly: ok" }] }],
          maxTokens: 16,
        }),
      );
      expect(reply.toLowerCase()).toContain("ok");
    },
  );

  it.skipIf(!process.env.AWS_REGION || !process.env.BEDROCK_CLAUDE_MODEL)(
    "Bedrock Claude (native Messages) streams a reply",
    { timeout: 60_000 },
    async () => {
      const model = process.env.BEDROCK_CLAUDE_MODEL!;
      const provider = new AnthropicProvider({
        baseURL: `https://bedrock-runtime.${process.env.AWS_REGION}.amazonaws.com`,
        bedrock: { region: process.env.AWS_REGION! },
        defaultModel: model,
      });
      const reply = await text(
        provider.stream({
          model,
          messages: [{ role: "user", content: [{ type: "text", text: "Reply with exactly: ok" }] }],
          maxTokens: 16,
        }),
      );
      expect(reply.toLowerCase()).toContain("ok");
    },
  );
});

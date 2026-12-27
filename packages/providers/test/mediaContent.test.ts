import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import { describe, expect, it } from "vitest";
import { toAnthropicMessage } from "../src/anthropicWire.js";
import { toGeminiContents } from "../src/gemini.js";
import { buildOpenAIMessages } from "../src/openaiChatApi.js";
import { buildResponsesInput } from "../src/openaiResponsesApi.js";

const audioMessage: ProviderMessage = {
  role: "user",
  content: [
    { type: "audio", mediaType: "audio/wav", base64: "UklGRg==" },
    { type: "text", text: "transcribe this" },
  ],
};

describe("audio content through provider dialects", () => {
  it("Gemini maps audio to native inlineData", () => {
    const contents = toGeminiContents([audioMessage]) as Array<{ role: string; parts: unknown[] }>;
    expect(contents[0]?.parts).toEqual([{ inlineData: { mimeType: "audio/wav", data: "UklGRg==" } }, { text: "transcribe this" }]);
  });

  it("Anthropic emits an explicit omission note because Messages has no audio input", () => {
    const msg = toAnthropicMessage(audioMessage) as { content: Array<Record<string, unknown>> };
    expect(msg.content[0]).toMatchObject({ type: "text" });
    expect(String(msg.content[0]?.text)).toMatch(/audio attachment omitted.*does not accept audio input/);
    expect(JSON.stringify(msg)).not.toContain("UklGRg==");
  });

  it("OpenAI Chat Completions maps wav/mp3 natively and notes unsupported formats", () => {
    const messages = buildOpenAIMessages(undefined, [audioMessage]) as Array<{ role: string; content: unknown }>;
    expect(messages[0]?.content).toEqual([
      { type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
      { type: "text", text: "transcribe this" },
    ]);

    const unsupported = buildOpenAIMessages(undefined, [
      {
        role: "user",
        content: [{ type: "audio", mediaType: "audio/ogg", base64: "T2dn" }],
      },
    ]) as Array<{ role: string; content: unknown }>;
    expect(unsupported[0]?.content).toBe("[audio attachment omitted: Chat Completions input_audio accepts wav or mp3, got audio/ogg]");
  });

  it("OpenAI Responses maps audio to input_audio.audio_url and notes unsupported formats", () => {
    const input = buildResponsesInput([audioMessage]) as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(input[0]?.content).toEqual([
      { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" },
      { type: "input_text", text: "transcribe this" },
    ]);

    const unsupported = buildResponsesInput([
      {
        role: "user",
        content: [{ type: "audio", mediaType: "audio/amr", base64: "QU1S" }],
      },
    ]) as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(unsupported[0]?.content).toEqual([
      {
        type: "input_text",
        text: "[audio attachment omitted: Responses input_audio does not accept audio/amr]",
      },
    ]);
  });
});

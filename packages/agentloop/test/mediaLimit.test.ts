import { describe, expect, it } from "vitest";
import type { ProviderMessage } from "@codepilot/contracts/chatProvider.js";
import { parseMediaCountLimit } from "@codepilot/contracts/provider.js";
import { MediaLimitStore, boundProviderMedia, measureProviderMedia, validateProviderMedia } from "@codepilot/agentloop/mediaLimit.js";
import { selectRetainedUserMessages } from "@codepilot/agentloop/agentMessages.js";

function imageMessage(text: string, bytes: number): ProviderMessage {
  return {
    role: "user",
    content: [
      { type: "text", text },
      { type: "image", mediaType: "image/png", base64: "a".repeat(bytes) },
    ],
  };
}

describe("media count limit parsing", () => {
  it("parses media kind and numeric cap from provider errors", () => {
    expect(parseMediaCountLimit("messages.0.content: too many images, at most 5 images per request")).toEqual({
      kinds: ["image"],
      max: 5,
    });
    expect(parseMediaCountLimit("400: maximum number of PDFs is 3")).toEqual({ kinds: ["pdf"], max: 3 });
    expect(parseMediaCountLimit("too many attachments per message")).toEqual({
      kinds: ["image", "pdf", "video", "audio"],
      max: undefined,
    });
    expect(parseMediaCountLimit("image exceeds 5 MB maximum")).toBeUndefined();
    expect(parseMediaCountLimit("invalid api key")).toBeUndefined();
  });
});

describe("media preflight validation", () => {
  it("rejects corrupt base64, repairs detected image MIME types, and rejects encrypted PDFs", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]).toString("base64");
    const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF").toString("base64");
    const encryptedPdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Encrypt 2 0 R >>\nendobj\n%%EOF").toString("base64");
    const messages: ProviderMessage[] = [
      {
        role: "user",
        content: [
          { type: "image", mediaType: "image/png", base64: "not base64!" },
          { type: "image", mediaType: "image/png", base64: jpeg },
          { type: "document", mediaType: "application/pdf", base64: pdf, fileName: "ok.pdf" },
          { type: "document", mediaType: "application/pdf", base64: encryptedPdf, fileName: "locked.pdf" },
        ],
      },
    ];
    const out = validateProviderMedia(messages);
    expect(out[0]?.content[0]).toMatchObject({ type: "text" });
    expect(JSON.stringify(out[0]?.content[0])).toContain("not valid base64");
    expect(out[0]?.content[1]).toMatchObject({ type: "image", mediaType: "image/jpeg" });
    expect(out[0]?.content[2]).toMatchObject({ type: "document", mediaType: "application/pdf" });
    expect(out[0]?.content[3]).toMatchObject({ type: "text" });
    expect(JSON.stringify(out[0]?.content[3])).toContain("locked.pdf");
  });

  it("replaces media whose modality the model explicitly does not accept", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]).toString("base64");
    const audio = Buffer.from("RIFF0000WAVE").toString("base64");
    const messages: ProviderMessage[] = [
      {
        role: "user",
        content: [
          { type: "image", mediaType: "image/jpeg", base64: jpeg },
          { type: "audio", mediaType: "audio/wav", base64: audio },
        ],
      },
    ];
    const out = validateProviderMedia(messages, { modalities: ["text", "image"] });
    expect(out[0]?.content[0]).toMatchObject({ type: "image" });
    expect(out[0]?.content[1]).toMatchObject({ type: "text" });
    expect(JSON.stringify(out[0]?.content[1])).toContain("does not support audio input");
    // Catalog default ["text"] is treated as unknown for image support.
    const legacy = validateProviderMedia(messages, { modalities: ["text"] });
    expect(legacy[0]?.content[0]).toMatchObject({ type: "image" });
    expect(legacy[0]?.content[1]).toMatchObject({ type: "text" });
  });
});

describe("request-wide media bounding", () => {
  it("keeps the newest media within learned count bounds and notes removed ones", () => {
    const messages = [
      imageMessage("first", 20),
      imageMessage("second", 20),
      imageMessage("third", 20),
    ];
    const bounded = boundProviderMedia(messages, { counts: { image: { trigger: 2, target: 1 } } });
    const measure = measureProviderMedia(bounded);
    expect(measure.counts.image).toBe(1);
    expect(JSON.stringify(bounded[0])).toContain("This image was removed");
    expect(JSON.stringify(bounded[1])).toContain("This image was removed");
    expect(bounded[2]?.content.some((b) => b.type === "image")).toBe(true);
    expect(messages[0]?.content.some((b) => b.type === "image")).toBe(true);
  });

  it("bounds total inline media bytes using trigger/target hysteresis", () => {
    const messages = [imageMessage("old", 80), imageMessage("new", 60)];
    const bounded = boundProviderMedia(messages, { totalBytes: { trigger: 100, target: 70 } });
    expect(measureProviderMedia(bounded).bytes).toBe(60);
    expect(bounded[0]?.content.some((b) => b.type === "image")).toBe(false);
    expect(bounded[1]?.content.some((b) => b.type === "image")).toBe(true);
  });
});

describe("learned media caps", () => {
  it("tightens route caps from explicit limits and session caps from per-turn limits", () => {
    const store = new MediaLimitStore();
    const sent = { image: 5, pdf: 0, video: 0, audio: 0 };
    expect(store.recordCountFailure("s1", "route", "too many images: at most 3 images per request", sent)).toBe(true);
    expect(store.bounds("s1", "route")?.counts?.image).toEqual({ trigger: 3, target: 2 });
    // Route cap is shared with another session.
    expect(store.bounds("s2", "route")?.counts?.image?.trigger).toBe(3);

    expect(store.recordCountFailure("s1", "route", "too many images per message", { ...sent, image: 2 })).toBe(true);
    expect(store.bounds("s1", "route")?.counts?.image?.trigger).toBe(1);
    // Per-turn caps stay session-scoped.
    expect(store.bounds("s2", "route")?.counts?.image?.trigger).toBe(3);

    expect(store.recordPayloadFailure("s1", "route", 5_000)).toBe(true);
    expect(store.bounds("s1", "route")?.totalBytes).toEqual({ trigger: 4_999, target: 2_499 });
    store.clearSession("s1");
    expect(store.bounds("s1", "route")?.totalBytes).toBeUndefined();
    expect(store.bounds("s1", "route")?.counts?.image?.trigger).toBe(3);
  });
});

describe("retained user messages for native compaction", () => {
  it("selects newest real user messages within budget, skipping tool turns and synthetic summaries", () => {
    const messages: ProviderMessage[] = [
      { role: "user", content: [{ type: "text", text: "old task " + "word ".repeat(120) }] },
      { role: "user", content: [{ type: "tool_result", toolCallId: "t1", content: "tool output" }] },
      { role: "user", content: [{ type: "text", text: "[Earlier conversation summary]\nold summary" }] },
      { role: "assistant", content: [{ type: "text", text: "reply" }] },
      { role: "user", content: [{ type: "text", text: "latest task " + "word ".repeat(120) }] },
    ];
    const retained = selectRetainedUserMessages(messages, 100);
    expect(retained).toHaveLength(1);
    expect(JSON.stringify(retained[0])).toContain("latest task");
    expect(JSON.stringify(retained)).not.toContain("tool output");
    expect(JSON.stringify(retained)).not.toContain("Earlier conversation summary");
  });

  it("keeps recent user text when merged beside tool results", () => {
    const messages: ProviderMessage[] = [
      {
        role: "user",
        content: [
          { type: "tool_result", toolCallId: "t1", content: "large tool output" },
          { type: "text", text: "user steer text" },
        ],
      },
    ];
    const retained = selectRetainedUserMessages(messages, 1_000);
    expect(retained).toEqual([{ role: "user", content: [{ type: "text", text: "user steer text" }] }]);
  });
});

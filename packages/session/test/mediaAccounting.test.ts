import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/contracts/events.js";
import { estimateEventTokens } from "@codepilot/context/compaction.js";
import { estimateTokens } from "@codepilot/context/tokens.js";
import { effectiveContextTokens } from "../src/compactionMeasure.js";
import { UsageState } from "../src/usageState.js";
import { estimateBoundedEventTokens, mediaTokenSaving } from "../src/mediaAccounting.js";

function imageEvent(id: string): Event {
  return {
    type: "message",
    id,
    role: "user",
    content: [{ type: "text", text: `image ${id}` }],
    images: [{ mediaType: "image/png", base64: "a".repeat(80) }],
  } as Event;
}

describe("media-aware token estimates", () => {
  it("subtracts token cost of media the request budget would drop", () => {
    const events = [imageEvent("u1"), imageEvent("u2"), imageEvent("u3")];
    const host = {
      config: { provider: "openai", apiStyle: "responses" as const },
      model: "gpt-4o",
      mediaBounds: () => ({ counts: { image: { trigger: 2, target: 1 } } }),
    };
    const raw = estimateEventTokens(events, estimateTokens);
    expect(mediaTokenSaving(events, host.mediaBounds())).toBe(3_200);
    expect(estimateBoundedEventTokens(host, events)).toBe(raw - 3_200);
  });

  it("leaves estimates unchanged when all media fits", () => {
    const events = [imageEvent("u1")];
    const host = {
      config: { provider: "openai", apiStyle: "responses" as const },
      model: "gpt-4o",
      mediaBounds: () => ({ counts: { image: { trigger: 2, target: 1 } } }),
    };
    expect(mediaTokenSaving(events, host.mediaBounds())).toBe(0);
    expect(estimateBoundedEventTokens(host, events)).toBe(estimateEventTokens(events, estimateTokens));
  });

  it("anchor estimates subtract media displaced from the measured prefix by newer trailing media", () => {
    const events = [imageEvent("u1")];
    const usageState = new UsageState();
    usageState.setAnchor({ input: 1_000, eventCount: 1, mediaSaving: 0 });
    const host = {
      config: { provider: "openai", apiStyle: "responses" as const },
      model: "gpt-4o",
      events,
      usageState,
      mediaBounds: () => ({ counts: { image: { trigger: 1, target: 1 } } }),
    };
    expect(effectiveContextTokens(host as never, 0)).toBe(1_000);
    events.push(imageEvent("u2"));
    const rawTrailing = estimateEventTokens([events[1]!], estimateTokens);
    const bounded = effectiveContextTokens(host as never, 0);
    expect(bounded).toBeLessThan(1_000 + rawTrailing);
    expect(bounded).toBeGreaterThanOrEqual(1_000);
  });
});

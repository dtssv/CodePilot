import { describe, expect, it } from "vitest";
import type { Event } from "@codepilot/core";
import { clearHistoryMediaStore, getHistoryMedia, offloadHistoryEventsMedia } from "../src/server/historyMedia.js";
import { sliceHistoryTail } from "../src/server.js";

function imageEvent(role: "user" | "assistant", base64: string): Event {
  return {
    type: "message",
    id: `msg-${role}-${base64.slice(0, 4)}`,
    role,
    content: [{ type: "text", text: "with image" }],
    images: [{ mediaType: "image/png", base64 }],
  } as Event;
}

describe("history media offload", () => {
  it("replaces large inline payloads with content ids while keeping the source event intact", () => {
    clearHistoryMediaStore();
    const payload = Buffer.alloc(2048, 7).toString("base64");
    const source = imageEvent("user", payload);
    const offloaded = offloadHistoryEventsMedia([source]);
    const image = (offloaded[0] as Extract<Event, { type: "message" }>).images?.[0];
    expect(image?.base64).toBe("");
    expect(image?.mediaId).toMatch(/^[a-f0-9]{24}$/);
    expect((source as Extract<Event, { type: "message" }>).images?.[0]?.base64).toBe(payload);
    expect(getHistoryMedia(image!.mediaId!)).toEqual({ mediaType: "image/png", base64: payload });
  });

  it("offloads sliced resume pages and leaves small images inline", () => {
    clearHistoryMediaStore();
    const large = Buffer.alloc(4096, 3).toString("base64");
    const events = [imageEvent("user", large), imageEvent("assistant", "AAAA")];
    const sliced = sliceHistoryTail(events, 10);
    const first = (sliced.events[0] as Extract<Event, { type: "message" }>).images?.[0];
    const second = (sliced.events[1] as Extract<Event, { type: "message" }>).images?.[0];
    expect(first?.mediaId).toBeTruthy();
    expect(first?.base64).toBe("");
    expect(second?.base64).toBe("AAAA");
  });
});

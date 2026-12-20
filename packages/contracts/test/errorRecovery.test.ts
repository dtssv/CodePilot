// Error recovery guidance: an error row must end in a next step, not a bare
// underlying string. Classification rides the shared provider-failure
// classifier (framed status authoritative); guidance is one canonical
// phrasing per class so no client improvises its own.

import { describe, expect, it } from "vitest";
import { errorRecoveryCopy } from "../src/errorRecovery.js";

describe("errorRecoveryCopy", () => {
  it("auth failures point at re-authentication, never retry", () => {
    const copy = errorRecoveryCopy("401: invalid api key provided");
    expect(copy).toBeDefined();
    expect(copy!.toLowerCase()).toMatch(/log ?in|connect|api key|auth/);
    expect(copy!.toLowerCase()).not.toContain("/retry");
  });

  it("rate limits point at waiting or switching provider", () => {
    const copy = errorRecoveryCopy("429: rate limit exceeded");
    expect(copy).toBeDefined();
    expect(copy!.toLowerCase()).toMatch(/wait|moment|switch|another provider/);
  });

  it("quota exhaustion points at billing or another provider — waiting does not help", () => {
    const copy = errorRecoveryCopy("429: insufficient quota — exceeded your current quota");
    expect(copy).toBeDefined();
    expect(copy!.toLowerCase()).toMatch(/quota|billing|plan|another provider/);
  });

  it("transport failures point at the network connection", () => {
    const copy = errorRecoveryCopy("fetch failed: ECONNRESET");
    expect(copy).toBeDefined();
    expect(copy!.toLowerCase()).toMatch(/network|connection|internet/);
  });

  it("overloaded/5xx suggests retrying in a moment", () => {
    const copy = errorRecoveryCopy("529: service overloaded");
    expect(copy).toBeDefined();
    expect(copy!.toLowerCase()).toMatch(/retry|moment|again/);
  });

  it("messages that already embed their own guidance are left alone", () => {
    const selfGuided =
      "Reached maxTurns (25): the model was still calling tools, so the run stopped before finishing. " +
      "Send another message to continue the conversation, or raise/remove maxTurns in config for long tasks.";
    expect(errorRecoveryCopy(selfGuided)).toBeNull();
  });

  it("context overflow points at compaction or a new session, not malformed-request copy", () => {
    const copy = errorRecoveryCopy("400: prompt is too long — maximum context length exceeded");
    expect(copy).toBeDefined();
    expect(copy).toContain("/compact");
    expect(copy!.toLowerCase()).not.toContain("malformed");
  });

  it("content-policy blocks point at rephrasing the request", () => {
    const copy = errorRecoveryCopy("400: blocked by content_policy");
    expect(copy).toBeDefined();
    expect(copy!.toLowerCase()).toMatch(/rephrase|policy|blocked/);
  });

  it("payload-too-large points at shrinking the input", () => {
    const copy = errorRecoveryCopy("413: payload too large");
    expect(copy).toBeDefined();
    expect(copy!.toLowerCase()).toMatch(/large|shrink|reduce|smaller/);
  });

  it("unclassified errors fall back to the generic continue step", () => {
    const copy = errorRecoveryCopy("something completely unexpected happened");
    expect(copy).toBeDefined();
    expect(copy!.toLowerCase()).toMatch(/retry|continue|send/);
  });
});

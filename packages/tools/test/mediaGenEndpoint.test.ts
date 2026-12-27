// Direct pins for media endpoint resolution, exercised through the public
// per-tool wrappers: the shared resolver is internal to the tools package,
// and the wrappers are its only public faces. The edge semantics — blank
// means absent, explicit off means off, model defaulting per tool — decide
// whether the opt-in media tools even appear in the registry.

import { describe, expect, it } from "vitest";
import { resolveImageEndpoint } from "@codepilot/tools/imageGen.js";
import { resolveVideoEndpoint } from "@codepilot/tools/videoGen.js";

describe("media endpoint resolution", () => {
  it("absent config resolves to null (tool stays unregistered)", () => {
    expect(resolveImageEndpoint(undefined)).toBeNull();
    expect(resolveVideoEndpoint(undefined)).toBeNull();
  });

  it("explicit enabled:false resolves to null even with endpoint material", () => {
    const cfg = { enabled: false, baseURL: "http://x", apiKey: "k" };
    expect(resolveImageEndpoint(cfg)).toBeNull();
    expect(resolveVideoEndpoint(cfg)).toBeNull();
  });

  it("blank baseURL or apiKey resolves to null — whitespace is not configuration", () => {
    expect(resolveImageEndpoint({ baseURL: "  ", apiKey: "k" })).toBeNull();
    expect(resolveImageEndpoint({ baseURL: "http://x", apiKey: " " })).toBeNull();
    expect(resolveImageEndpoint({ apiKey: "k" })).toBeNull();
    expect(resolveImageEndpoint({ baseURL: "http://x" })).toBeNull();
  });

  it("a complete endpoint resolves with per-tool default models", () => {
    const cfg = { baseURL: "http://x", apiKey: "k" };
    expect(resolveImageEndpoint(cfg)).toEqual({
      baseURL: "http://x",
      apiKey: "k",
      model: "gpt-image-1",
    });
    expect(resolveVideoEndpoint(cfg)).toEqual({
      baseURL: "http://x",
      apiKey: "k",
      model: "sora-2",
    });
  });

  it("an explicit model overrides the default and is trimmed", () => {
    expect(
      resolveImageEndpoint({
        baseURL: "http://x",
        apiKey: "k",
        model: "  dall-e-3  ",
      })?.model,
    ).toBe("dall-e-3");
    // A blank explicit model falls back to the default rather than wiring "".
    expect(resolveImageEndpoint({ baseURL: "http://x", apiKey: "k", model: "  " })?.model).toBe("gpt-image-1");
  });
});

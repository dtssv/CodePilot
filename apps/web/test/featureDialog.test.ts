import { afterEach, describe, expect, it, vi } from "vitest";

import { consumePendingFeature, hasPendingFeature, isFeatureSection, openFeature } from "../src/components/featureNav.js";

afterEach(() => {
  consumePendingFeature();
  vi.unstubAllGlobals();
});

describe("feature sections", () => {
  it("includes the background sub-agent task center", () => {
    expect(isFeatureSection("subagents")).toBe(true);
    expect(isFeatureSection("general")).toBe(false);
  });

  it("keeps an open request pending until the lazy dialog mounts", () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal("window", { dispatchEvent });

    openFeature("invocations", "write_file");
    expect(dispatchEvent).toHaveBeenCalledOnce();
    expect(hasPendingFeature()).toBe(true);
    expect(consumePendingFeature()).toEqual({ section: "invocations", args: "write_file" });
    expect(hasPendingFeature()).toBe(false);
  });
});

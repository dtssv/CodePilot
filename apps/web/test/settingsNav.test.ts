import { afterEach, describe, expect, it, vi } from "vitest";

import { consumePendingSettingsNav, dispatchSettingsNav } from "../src/components/settings/settingsNav.js";

afterEach(() => {
  consumePendingSettingsNav();
  vi.unstubAllGlobals();
});

describe("settings navigation", () => {
  it("keeps the requested section pending until the lazy panel mounts", () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal("window", { dispatchEvent });

    dispatchSettingsNav("models");
    expect(dispatchEvent).toHaveBeenCalledOnce();
    expect(consumePendingSettingsNav()).toBe("models");
    expect(consumePendingSettingsNav()).toBeUndefined();
  });
});

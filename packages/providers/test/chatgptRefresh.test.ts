// Config-boundary refresh: expiring bundles refresh and realign the preset,
// fresh bundles and missing pieces are untouched, network failure is
// fail-soft. Fetch is stubbed — no real endpoints.

import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshChatGptIfExpiring } from "../src/chatgptRefresh.js";
import { saveChatGptCredential, loadChatGptCredential, clearChatGptCredential } from "@codepilot/providers/chatgptStore.js";

function expiringBundle() {
  return {
    access: "old-at",
    refresh: "rt",
    expiresAt: Date.now() - 1000,
    clientId: "cid",
    scopes: [],
  };
}
function freshBundle() {
  return {
    access: "good-at",
    refresh: "rt",
    expiresAt: Date.now() + 3_600_000,
    clientId: "cid",
    scopes: [],
  };
}
const configWithPreset = {
  providers: { openai: { apiKey: "stale-key" } },
} as never;

describe("chatgpt config-boundary refresh", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await clearChatGptCredential();
  });

  it("expiring bundle refreshes and realigns the preset apiKey", async () => {
    saveChatGptCredential(expiringBundle());
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          access_token: "fresh-at",
          refresh_token: "rt2",
          expires_in: 3600,
          scope: "openid chatgpt.tokens.use.direct",
        }),
      }),
    );
    const out = await refreshChatGptIfExpiring(configWithPreset);
    expect((out as never as { providers: { openai: { apiKey: string } } }).providers.openai.apiKey).toBe("fresh-at");
    expect(loadChatGptCredential()!.access).toBe("fresh-at");
  });

  it("fresh bundle leaves the config reference untouched and never hits network", async () => {
    saveChatGptCredential(freshBundle());
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const out = await refreshChatGptIfExpiring(configWithPreset);
    expect(out).toBe(configWithPreset);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("no bundle and no openai preset are both no-ops", async () => {
    expect(await refreshChatGptIfExpiring(configWithPreset)).toBe(configWithPreset);
    saveChatGptCredential(expiringBundle());
    expect(await refreshChatGptIfExpiring({ providers: {} } as never)).toEqual({
      providers: {},
    });
  });

  it("network failure is fail-soft — stale token stands, config loads", async () => {
    saveChatGptCredential(expiringBundle());
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const out = await refreshChatGptIfExpiring(configWithPreset);
    expect(out).toBe(configWithPreset);
  });
});

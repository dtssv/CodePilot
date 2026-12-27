// Installation-scoped ChatGPT credential persistence: roundtrip shape,
// device-ID stability, truthful sign-out no-op. HOME is redirected to a temp
// dir by the shared test setup, so nothing touches the real user config.

import { describe, expect, it } from "vitest";
import { clearChatGptCredential, loadChatGptCredential, loadOrCreateDeviceId, saveChatGptCredential } from "@codepilot/providers/chatgptStore.js";

describe("chatgpt credential store", () => {
  it("device id is a stable lowercase uuid across calls", () => {
    const a = loadOrCreateDeviceId();
    const b = loadOrCreateDeviceId();
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("credential roundtrips through the store", () => {
    expect(loadChatGptCredential()).toBeUndefined();
    const cred = {
      access: "at",
      refresh: "rt",
      expiresAt: 123,
      clientId: "cid",
      scopes: ["openid"],
    };
    saveChatGptCredential(cred);
    expect(loadChatGptCredential()).toEqual(cred);
  });

  it("clear reports whether anything was stored and is idempotent", async () => {
    saveChatGptCredential({
      access: "a",
      refresh: "r",
      expiresAt: 1,
      clientId: "c",
      scopes: [],
    });
    expect(await clearChatGptCredential()).toBe(true);
    expect(loadChatGptCredential()).toBeUndefined();
    expect(await clearChatGptCredential()).toBe(false);
  });
});

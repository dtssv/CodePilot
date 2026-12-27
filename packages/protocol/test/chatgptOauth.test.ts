// ChatGPT PKCE sign-in host: start surfaces the authorization URL, manual
// input resolves the pasted callback race, completion saves the bundle then
// persists the access token, and cancel returns to idle.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  login: vi.fn(),
  save: vi.fn(),
  deviceId: vi.fn(() => "00000000-0000-4000-8000-000000000000"),
}));

vi.mock("@codepilot/core", () => ({
  loadOrCreateDeviceId: mocks.deviceId,
  loginChatGpt: mocks.login,
  saveChatGptCredential: mocks.save,
}));

import { cancelChatGptAuth, getChatGptAuthSnapshot, startChatGptAuth, submitChatGptAuthInput } from "../src/server/chatgptOauth.js";

async function waitFor(pred: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

beforeEach(() => {
  cancelChatGptAuth();
  mocks.login.mockReset();
  mocks.save.mockReset();
});

afterEach(() => {
  cancelChatGptAuth();
});

describe("ChatGPT sign-in host", () => {
  it("surfaces the auth URL, persists the bundle and token, then lands authorized", async () => {
    let resolveLogin: (credential: unknown) => void = () => {};
    mocks.login.mockImplementation(async (callbacks: { onAuthUrl: (url: string) => void }) => {
      callbacks.onAuthUrl("https://auth.openai.com/authorize?state=x");
      return await new Promise((resolve) => {
        resolveLogin = resolve;
      });
    });
    const tokens: string[] = [];
    const started = await startChatGptAuth({
      onToken: async (token) => {
        tokens.push(token);
      },
    });
    expect(started.state).toBe("pending");
    await waitFor(() => getChatGptAuthSnapshot().url === "https://auth.openai.com/authorize?state=x");
    resolveLogin({ access: "access-1", refresh: "refresh-1", expiresAt: 1, clientId: "cid", scopes: [] });
    await waitFor(() => getChatGptAuthSnapshot().state === "authorized");
    expect(mocks.save).toHaveBeenCalledWith({ access: "access-1", refresh: "refresh-1", expiresAt: 1, clientId: "cid", scopes: [] });
    expect(tokens).toEqual(["access-1"]);
  });

  it("resolves a pasted callback through the manual-code channel", async () => {
    let manual: Promise<string> | undefined;
    mocks.login.mockImplementation(async (callbacks: { manualCode?: Promise<string> }) => {
      manual = callbacks.manualCode;
      return await manual;
    });
    await startChatGptAuth({ onToken: async () => {} });
    const snapshot = submitChatGptAuthInput("http://127.0.0.1:1455/auth/callback?code=a&state=x&client_id=c");
    expect(snapshot.state).toBe("pending");
    await expect(manual).resolves.toContain("/auth/callback");
  });

  it("cancel aborts the flow and returns to idle", async () => {
    mocks.login.mockImplementation((callbacks: { signal?: AbortSignal }) => {
      return new Promise((_, reject) => {
        callbacks.signal?.addEventListener("abort", () => reject(new Error("Login cancelled")), { once: true });
      });
    });
    await startChatGptAuth({ onToken: async () => {} });
    expect(cancelChatGptAuth()).toEqual({ state: "idle" });
    await new Promise((r) => setTimeout(r, 20));
    expect(getChatGptAuthSnapshot()).toEqual({ state: "idle" });
  });
});

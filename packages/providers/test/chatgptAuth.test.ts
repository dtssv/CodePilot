// ChatGPT OAuth unit matrix: PKCE shape, callback/manual-input parsing,
// credential contract validation, refresh-expiry logic. Network paths are
// exercised through a stubbed global fetch — never real endpoints.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  authorizationResultFromManualInput,
  credentialFromTokenResponse,
  exchangeChatGptCode,
  generatePkce,
  isChatGptCredentialExpiring,
  refreshChatGptCredential,
} from "@codepilot/providers/chatgptAuth.js";

describe("chatgpt oauth", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("pkce verifier and challenge are distinct base64url values", () => {
    const a = generatePkce();
    const b = generatePkce();
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a.challenge).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a.verifier).not.toBe(b.verifier);
    expect(a.challenge).not.toBe(a.verifier);
  });

  it("manual input parsing validates origin, state, and issued client id", () => {
    const good = "http://127.0.0.1:1455/auth/callback?code=abc&state=st&client_id=cid";
    expect(authorizationResultFromManualInput(good, "st")).toEqual({
      code: "abc",
      clientId: "cid",
    });
    expect(() => authorizationResultFromManualInput("not a url", "st")).toThrow(/full callback URL/);
    expect(() => authorizationResultFromManualInput("http://evil.example/auth/callback?code=a&state=st&client_id=c", "st")).toThrow(/must start with/);
    expect(() => authorizationResultFromManualInput("http://127.0.0.1:1455/auth/callback?code=a&state=wrong&client_id=c", "st")).toThrow(/state mismatch/);
    expect(() => authorizationResultFromManualInput("http://127.0.0.1:1455/auth/callback?error=access_denied&state=st", "st")).toThrow(/access_denied/);
  });

  it("credential validation enforces the direct-token scope", () => {
    const base = {
      access_token: "at",
      refresh_token: "rt",
      expires_in: 3600,
      scope: "openid chatgpt.tokens.use.direct",
    };
    const cred = credentialFromTokenResponse(base, "cid");
    expect(cred.access).toBe("at");
    expect(cred.clientId).toBe("cid");
    expect(cred.expiresAt).toBeGreaterThan(Date.now());
    expect(() => credentialFromTokenResponse({ ...base, scope: "openid profile" }, "cid")).toThrow(/chatgpt\.tokens\.use\.direct/);
    expect(() => credentialFromTokenResponse({ ...base, expires_in: -1 }, "cid")).toThrow(/expires_in/);
    expect(() => credentialFromTokenResponse({ ...base, access_token: "" }, "cid")).toThrow(/access_token/);
  });

  it("exchange posts the authorization_code grant with pkce verifier", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: "at",
        refresh_token: "rt",
        expires_in: 3600,
        id_token: "idt",
        scope: "openid chatgpt.tokens.use.direct",
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const cred = await exchangeChatGptCode("code-1", "verifier-1", "cid-1");
    expect(cred.access).toBe("at");
    const body = fetchMock.mock.calls[0]![1].body as URLSearchParams;
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("code-1");
    expect(body.get("code_verifier")).toBe("verifier-1");
    expect(body.get("resource")).toBe("https://api.openai.com/v1");
  });

  it("exchange rejects a token response without an id token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          access_token: "at",
          refresh_token: "rt",
          expires_in: 3600,
          scope: "openid chatgpt.tokens.use.direct",
        }),
      }),
    );
    await expect(exchangeChatGptCode("c", "v", "cid")).rejects.toThrow(/ID token/);
  });

  it("refresh posts the refresh_token grant against the issued client id", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: "at2",
        refresh_token: "rt2",
        expires_in: 3600,
        scope: "openid chatgpt.tokens.use.direct",
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const prior = {
      access: "at",
      refresh: "rt",
      expiresAt: Date.now() - 1,
      clientId: "cid-9",
      scopes: [],
    };
    const next = await refreshChatGptCredential(prior);
    expect(next.access).toBe("at2");
    const body = fetchMock.mock.calls[0]![1].body as URLSearchParams;
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("rt");
    expect(body.get("client_id")).toBe("cid-9");
    await expect(refreshChatGptCredential({ ...prior, clientId: "" })).rejects.toThrow(/client ID/);
  });

  it("expiry check compares against the pre-computed boundary", () => {
    const cred = {
      access: "a",
      refresh: "r",
      expiresAt: 1000,
      clientId: "c",
      scopes: [],
    };
    expect(isChatGptCredentialExpiring(cred, 999)).toBe(false);
    expect(isChatGptCredentialExpiring(cred, 1000)).toBe(true);
  });
});

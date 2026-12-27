// xAI device-flow unit matrix: https-only verification URIs, token response
// contract (non-rotating refresh, default lifetime), refresh grant shape,
// store roundtrip. Fetch is stubbed — never real endpoints.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isXaiCredentialExpiring,
  parseXaiDeviceCode,
  refreshXaiCredential,
  validateVerificationUri,
  xaiCredentialFromTokenResponse,
} from "@codepilot/providers/xaiAuth.js";
import { clearXaiCredential, loadXaiCredential, saveXaiCredential } from "@codepilot/providers/xaiStore.js";

describe("xai oauth", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await clearXaiCredential();
  });

  it("verification URIs must be https — anything else is untrusted", () => {
    expect(validateVerificationUri("https://x.ai/device")).toBe("https://x.ai/device");
    expect(() => validateVerificationUri("http://evil.example")).toThrow(/Untrusted/);
    expect(() => validateVerificationUri("javascript:alert(1)")).toThrow(/Untrusted/);
    expect(() => validateVerificationUri("not a url")).toThrow(/Untrusted/);
  });

  it("device code parsing enforces required fields and defaults interval", () => {
    const parsed = parseXaiDeviceCode({
      device_code: "dc",
      user_code: "uc",
      verification_uri: "https://x.ai/device",
      expires_in: 900,
    });
    expect(parsed.deviceCode).toBe("dc");
    expect(parsed.intervalSeconds).toBe(5);
    expect(() =>
      parseXaiDeviceCode({
        user_code: "uc",
        verification_uri: "https://x.ai",
        expires_in: 1,
      }),
    ).toThrow(/device_code/);
  });

  it("token response keeps the previous refresh token when not rotated", () => {
    const rotated = xaiCredentialFromTokenResponse({ access_token: "a1", refresh_token: "r2", expires_in: 3600 }, "r1");
    expect(rotated.refresh).toBe("r2");
    const kept = xaiCredentialFromTokenResponse({ access_token: "a1", expires_in: 3600 }, "r1");
    expect(kept.refresh).toBe("r1");
    // expires_in falls back to the default lifetime.
    const defaulted = xaiCredentialFromTokenResponse({
      access_token: "a1",
      refresh_token: "r1",
    });
    expect(defaulted.expiresAt).toBeGreaterThan(Date.now() + 3000 * 1000);
    expect(() => xaiCredentialFromTokenResponse({ access_token: "a1" })).toThrow(/refresh_token/);
  });

  it("refresh posts the refresh_token grant against the public client id", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: "a2", expires_in: 3600 }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const next = await refreshXaiCredential({
      access: "a1",
      refresh: "r1",
      expiresAt: 0,
    });
    expect(next.access).toBe("a2");
    expect(next.refresh).toBe("r1"); // not rotated — previous survives
    const body = fetchMock.mock.calls[0]![1].body as URLSearchParams;
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("refresh_token")).toBe("r1");
  });

  it("refresh failure surfaces the server error detail", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        json: async () => ({
          error: "invalid_grant",
          error_description: "expired",
        }),
      }),
    );
    await expect(refreshXaiCredential({ access: "a", refresh: "r", expiresAt: 0 })).rejects.toThrow(/invalid_grant: expired/);
  });

  it("expiry check and store roundtrip with truthful sign-out", async () => {
    const cred = { access: "a", refresh: "r", expiresAt: 1000 };
    expect(isXaiCredentialExpiring(cred, 999)).toBe(false);
    expect(isXaiCredentialExpiring(cred, 1000)).toBe(true);
    expect(loadXaiCredential()).toBeUndefined();
    saveXaiCredential({ access: "at", refresh: "rt", expiresAt: 42 });
    expect(loadXaiCredential()).toEqual({
      access: "at",
      refresh: "rt",
      expiresAt: 42,
    });
    expect(await clearXaiCredential()).toBe(true);
    expect(await clearXaiCredential()).toBe(false);
  });
});

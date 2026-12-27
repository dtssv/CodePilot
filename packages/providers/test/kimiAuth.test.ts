// Kimi device-flow unit matrix: token response contract, expiry logic,
// refresh grant shape, credential store roundtrip. Fetch is stubbed.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isKimiCredentialExpiring,
  parseKimiTokenResponse,
  pollKimiDeviceAuthorization,
  refreshKimiCredential,
  startKimiDeviceAuthorization,
} from "@codepilot/providers/kimiAuth.js";
import { clearKimiCredential, loadKimiCredential, saveKimiCredential } from "@codepilot/providers/kimiStore.js";

describe("kimi oauth", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await clearKimiCredential();
  });

  it("token response validation enforces all fields", () => {
    const cred = parseKimiTokenResponse({
      access_token: "at",
      refresh_token: "rt",
      expires_in: 3600,
    });
    expect(cred.access).toBe("at");
    expect(cred.expiresAt).toBeGreaterThan(Date.now());
    expect(() => parseKimiTokenResponse({ access_token: "at", expires_in: 3600 })).toThrow(/missing fields/);
    expect(() =>
      parseKimiTokenResponse({
        access_token: "at",
        refresh_token: "rt",
        expires_in: -1,
      }),
    ).toThrow(/missing fields/);
    expect(() => parseKimiTokenResponse(null)).toThrow(/missing fields/);
  });

  it("refresh posts the refresh_token grant with the public client id", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        access_token: "at2",
        refresh_token: "rt2",
        expires_in: 3600,
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const next = await refreshKimiCredential({
      access: "at",
      refresh: "rt",
      expiresAt: 0,
    });
    expect(next.access).toBe("at2");
    const body = fetchMock.mock.calls[0]![1].body as string;
    expect(body).toContain("grant_type=refresh_token");
    expect(body).toContain("refresh_token=rt");
  });

  it("expiry check compares against the pre-computed boundary", () => {
    const cred = { access: "a", refresh: "r", expiresAt: 1000 };
    expect(isKimiCredentialExpiring(cred, 999)).toBe(false);
    expect(isKimiCredentialExpiring(cred, 1000)).toBe(true);
  });

  it("device authorization posts the public client and validates the response", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        device_code: "dc",
        user_code: "uc",
        verification_uri: "https://auth.example/device",
        verification_uri_complete: "https://auth.example/device?code=uc",
        interval: 1,
        expires_in: 60,
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const device = await startKimiDeviceAuthorization();
    expect(device).toMatchObject({
      deviceCode: "dc",
      userCode: "uc",
      intervalSeconds: 1,
      expiresInSeconds: 60,
    });
    expect(fetchMock.mock.calls[0]?.[1]?.body).toContain("client_id=");
  });

  it("polls through authorization_pending until the device grant succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        json: async () => ({ error: "authorization_pending" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          access_token: "at",
          refresh_token: "rt",
          expires_in: 3600,
        }),
      });
    vi.stubGlobal("fetch", fetchMock);
    const cred = await pollKimiDeviceAuthorization({
      deviceCode: "dc",
      userCode: "uc",
      verificationUri: "https://auth.example/device",
      verificationUriComplete: "https://auth.example/device?code=uc",
      intervalSeconds: 0.001,
      expiresInSeconds: 2,
    });
    expect(cred.access).toBe("at");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]?.body).toContain("device_code=dc");
  });

  it("surfaces device-flow terminal errors", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ error: "access_denied" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      pollKimiDeviceAuthorization({
        deviceCode: "dc",
        userCode: "uc",
        verificationUri: "https://auth.example/device",
        verificationUriComplete: "https://auth.example/device?code=uc",
        intervalSeconds: 0.001,
        expiresInSeconds: 2,
      }),
    ).rejects.toThrow(/denied/);
  });

  it("store roundtrips and sign-out is a truthful no-op", async () => {
    expect(loadKimiCredential()).toBeUndefined();
    saveKimiCredential({ access: "at", refresh: "rt", expiresAt: 42 });
    expect(loadKimiCredential()).toEqual({
      access: "at",
      refresh: "rt",
      expiresAt: 42,
    });
    expect(await clearKimiCredential()).toBe(true);
    expect(await clearKimiCredential()).toBe(false);
  });
});

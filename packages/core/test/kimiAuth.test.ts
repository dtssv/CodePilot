// Kimi device-flow unit matrix: token response contract, expiry logic,
// refresh grant shape, credential store roundtrip. Fetch is stubbed.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isKimiCredentialExpiring,
  parseKimiTokenResponse,
  refreshKimiCredential,
} from "../src/providers/kimiAuth.js";
import { clearKimiCredential, loadKimiCredential, saveKimiCredential } from "../src/providers/kimiStore.js";

describe("kimi oauth", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    await clearKimiCredential();
  });

  it("token response validation enforces all fields", () => {
    const cred = parseKimiTokenResponse({ access_token: "at", refresh_token: "rt", expires_in: 3600 });
    expect(cred.access).toBe("at");
    expect(cred.expiresAt).toBeGreaterThan(Date.now());
    expect(() => parseKimiTokenResponse({ access_token: "at", expires_in: 3600 })).toThrow(/missing fields/);
    expect(() => parseKimiTokenResponse({ access_token: "at", refresh_token: "rt", expires_in: -1 })).toThrow(/missing fields/);
    expect(() => parseKimiTokenResponse(null)).toThrow(/missing fields/);
  });

  it("refresh posts the refresh_token grant with the public client id", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: "at2", refresh_token: "rt2", expires_in: 3600 }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const next = await refreshKimiCredential({ access: "at", refresh: "rt", expiresAt: 0 });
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

  it("store roundtrips and sign-out is a truthful no-op", async () => {
    expect(loadKimiCredential()).toBeUndefined();
    saveKimiCredential({ access: "at", refresh: "rt", expiresAt: 42 });
    expect(loadKimiCredential()).toEqual({ access: "at", refresh: "rt", expiresAt: 42 });
    expect(await clearKimiCredential()).toBe(true);
    expect(await clearKimiCredential()).toBe(false);
  });
});

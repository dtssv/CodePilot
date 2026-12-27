// copilotAuth network surface: refresh-token and device-flow request/response
// mapping against an injected fetch — expiry arithmetic, optional field
// propagation, and the three failure shapes (transport error, OAuth error
// payload, missing access token).

import { describe, expect, it } from "vitest";

import { refreshCopilotAccessToken, startCopilotDeviceFlow } from "@codepilot/providers/copilotAuth.js";

function fakeFetch(payload: unknown, ok = true, status = 200): typeof fetch {
  return (async () => ({
    ok,
    status,
    text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload)),
  })) as typeof fetch;
}

describe("refreshCopilotAccessToken", () => {
  it("maps a full success payload including expiry arithmetic", async () => {
    const before = Date.now();
    const result = await refreshCopilotAccessToken("rt", {
      fetchImpl: fakeFetch({
        access_token: "at",
        token_type: "bearer",
        scope: "read:user",
        expires_in: 3600,
        refresh_token: "rt2",
        refresh_token_expires_in: 7200,
      }),
    });
    expect(result.accessToken).toBe("at");
    expect(result.refreshToken).toBe("rt2");
    expect(result.scope).toBe("read:user");
    expect(result.expiresAt).toBeGreaterThanOrEqual(before + 3600_000);
    expect(result.refreshTokenExpiresAt).toBeGreaterThanOrEqual(before + 7200_000);
  });

  it("omits optional fields absent from the payload", async () => {
    const result = await refreshCopilotAccessToken("rt", {
      fetchImpl: fakeFetch({ access_token: "at" }),
    });
    expect(result.accessToken).toBe("at");
    expect(result.tokenType).toBe("bearer");
    expect(result.expiresAt).toBeUndefined();
    expect(result.refreshToken).toBeUndefined();
    expect(result.scope).toBeUndefined();
  });

  it("throws with the OAuth error description when the payload carries one", async () => {
    await expect(
      refreshCopilotAccessToken("rt", {
        fetchImpl: fakeFetch({ error: "bad_refresh_token", error_description: "expired" }, false, 401),
      }),
    ).rejects.toThrow(/bad_refresh_token/);
  });

  it("throws when a technically-ok reply lacks the access token", async () => {
    await expect(
      refreshCopilotAccessToken("rt", {
        fetchImpl: fakeFetch({ token_type: "bearer" }),
      }),
    ).rejects.toThrow(/refresh failed/);
  });
});

describe("startCopilotDeviceFlow", () => {
  it("maps the device grant payload", async () => {
    const result = await startCopilotDeviceFlow({
      fetchImpl: fakeFetch({
        device_code: "dc",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5,
      }),
    });
    expect(result).toMatchObject({
      deviceCode: "dc",
      userCode: "ABCD-1234",
      verificationUri: "https://github.com/login/device",
      expiresIn: 900,
      interval: 5,
    });
  });

  it("throws on a non-JSON reply rather than returning a malformed grant", async () => {
    await expect(startCopilotDeviceFlow({ fetchImpl: fakeFetch("<html>error</html>") })).rejects.toThrow();
  });

  it("throws when the reply omits the device code", async () => {
    await expect(startCopilotDeviceFlow({ fetchImpl: fakeFetch({ user_code: "X" }) })).rejects.toThrow();
  });
});

describe("pollCopilotDeviceFlow", () => {
  const code = {
    deviceCode: "dc",
    userCode: "u",
    verificationUri: "https://x",
    expiresIn: 900,
    interval: 0,
  };

  function sequenceFetch(payloads: unknown[]): {
    fetchImpl: typeof fetch;
    calls: () => number;
  } {
    let n = 0;
    const fetchImpl = (async () => {
      const p = payloads[Math.min(n, payloads.length - 1)];
      n += 1;
      return { ok: true, status: 200, text: async () => JSON.stringify(p) };
    }) as typeof fetch;
    return { fetchImpl, calls: () => n };
  }

  it("authorization_pending keeps polling until the grant lands", async () => {
    const { fetchImpl, calls } = sequenceFetch([
      { error: "authorization_pending" },
      { error: "authorization_pending" },
      { access_token: "at", expires_in: 100 },
    ]);
    const { pollCopilotDeviceFlow } = await import("@codepilot/providers/copilotAuth.js");
    const r = await pollCopilotDeviceFlow(code, {
      fetchImpl,
      intervalSeconds: 0.001,
    });
    expect(r.accessToken).toBe("at");
    expect(calls()).toBe(3);
  });

  it("slow_down backs the interval off and reports through the callback", async () => {
    const { fetchImpl } = sequenceFetch([{ error: "slow_down" }, { access_token: "at" }]);
    const { pollCopilotDeviceFlow } = await import("@codepilot/providers/copilotAuth.js");
    const slowed: number[] = [];
    const r = await pollCopilotDeviceFlow(code, {
      fetchImpl,
      intervalSeconds: 0.001,
      onSlowDown: (s) => slowed.push(s),
    });
    expect(r.accessToken).toBe("at");
    expect(slowed.length).toBe(1);
  });

  it("expired_token surfaces as a typed CopilotAuthError", async () => {
    const { fetchImpl } = sequenceFetch([{ error: "expired_token" }]);
    const { pollCopilotDeviceFlow } = await import("@codepilot/providers/copilotAuth.js");
    await expect(pollCopilotDeviceFlow(code, { fetchImpl, intervalSeconds: 0.001 })).rejects.toThrow(/expired/);
  });

  it("access_denied surfaces the denial distinctly", async () => {
    const { fetchImpl } = sequenceFetch([{ error: "access_denied" }]);
    const { pollCopilotDeviceFlow } = await import("@codepilot/providers/copilotAuth.js");
    await expect(pollCopilotDeviceFlow(code, { fetchImpl, intervalSeconds: 0.001 })).rejects.toThrow(/denied/);
  });

  it("an aborted signal cancels the poll", async () => {
    const { fetchImpl } = sequenceFetch([{ error: "authorization_pending" }]);
    const { pollCopilotDeviceFlow } = await import("@codepilot/providers/copilotAuth.js");
    const ctl = new AbortController();
    ctl.abort();
    await expect(
      pollCopilotDeviceFlow(code, {
        fetchImpl,
        intervalSeconds: 0.001,
        signal: ctl.signal,
      }),
    ).rejects.toThrow(/cancelled/);
  });
});

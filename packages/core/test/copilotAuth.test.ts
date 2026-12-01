import { describe, expect, it } from "vitest";

import {
  CopilotAuthError,
  pollCopilotDeviceFlow,
  resolveGithubClientId,
  startCopilotDeviceFlow,
  type CopilotDeviceCode,
} from "../src/providers/copilotAuth.js";

const CODE: CopilotDeviceCode = {
  deviceCode: "dev-123",
  userCode: "ABCD-1234",
  verificationUri: "https://github.com/login/device",
  expiresIn: 900,
  interval: 5,
};

/** A fetch stand-in that replies with the given bodies in order. */
function scriptedFetch(replies: Array<{ status?: number; body: unknown }>) {
  const calls: URLSearchParams[] = [];
  const impl = (async (_url: string, init?: { body?: string }) => {
    calls.push(new URLSearchParams(init?.body ?? ""));
    const next = replies[calls.length - 1];
    if (!next) throw new Error("scriptedFetch: no reply for call " + calls.length);
    return {
      ok: (next.status ?? 200) < 400,
      status: next.status ?? 200,
      text: async () => JSON.stringify(next.body),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("startCopilotDeviceFlow", () => {
  it("returns the device + user code and defaults missing timings", async () => {
    const { impl, calls } = scriptedFetch([
      {
        body: {
          device_code: "dev-abc",
          user_code: "WXYZ-9999",
          verification_uri: "https://github.com/login/device",
        },
      },
    ]);
    const code = await startCopilotDeviceFlow({ clientId: "cid", fetchImpl: impl });
    expect(code).toEqual({
      deviceCode: "dev-abc",
      userCode: "WXYZ-9999",
      verificationUri: "https://github.com/login/device",
      expiresIn: 900,
      interval: 5,
    });
    // The scope only needs the account identity; no Copilot data scope exists.
    expect(calls[0].get("scope")).toBe("read:user");
    expect(calls[0].get("client_id")).toBe("cid");
  });

  it("surfaces a non-JSON body instead of guessing", async () => {
    const impl = (async () =>
      ({ ok: true, status: 200, text: async () => "<html>nope</html>" }) as unknown as Response) as unknown as typeof fetch;
    await expect(startCopilotDeviceFlow({ clientId: "cid", fetchImpl: impl })).rejects.toThrow(
      /not JSON/,
    );
  });

  it("fails when the response omits the user code", async () => {
    const { impl } = scriptedFetch([{ body: { device_code: "d", verification_uri: "u" } }]);
    await expect(startCopilotDeviceFlow({ clientId: "cid", fetchImpl: impl })).rejects.toThrow(
      /missing device_code/,
    );
  });
});

describe("pollCopilotDeviceFlow", () => {
  const fast = { intervalSeconds: 0.001, timeoutMs: 5_000 };

  it("keeps polling through authorization_pending, then returns the token", async () => {
    const { impl, calls } = scriptedFetch([
      { body: { error: "authorization_pending" } },
      { body: { error: "authorization_pending" } },
      { body: { access_token: "gho_tok", token_type: "bearer", scope: "read:user" } },
    ]);
    const res = await pollCopilotDeviceFlow(CODE, { clientId: "cid", fetchImpl: impl, ...fast });
    expect(res.accessToken).toBe("gho_tok");
    expect(res.tokenType).toBe("bearer");
    expect(calls).toHaveLength(3);
    expect(calls[0].get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:device_code");
    expect(calls[0].get("device_code")).toBe("dev-123");
  });

  it("backs off further on slow_down and reports the new interval", async () => {
    const seen: number[] = [];
    const { impl } = scriptedFetch([
      { body: { error: "slow_down" } },
      { body: { access_token: "gho_ok" } },
    ]);
    const res = await pollCopilotDeviceFlow(CODE, {
      clientId: "cid",
      fetchImpl: impl,
      ...fast,
      onSlowDown: (s) => void seen.push(s),
    });
    expect(res.accessToken).toBe("gho_ok");
    // GitHub asks for +5s on top of the current interval, which the test
    // shortened to 1ms — so the reported interval rounds to 5 seconds.
    expect(seen).toEqual([5]);
  });

  it("rejects when the user denies the authorization", async () => {
    const { impl } = scriptedFetch([{ body: { error: "access_denied" } }]);
    await expect(
      pollCopilotDeviceFlow(CODE, { clientId: "cid", fetchImpl: impl, ...fast }),
    ).rejects.toBeInstanceOf(CopilotAuthError);
  });

  it("rejects once the code expires", async () => {
    const { impl } = scriptedFetch([{ body: { error: "expired_token" } }]);
    await expect(
      pollCopilotDeviceFlow(CODE, { clientId: "cid", fetchImpl: impl, ...fast }),
    ).rejects.toThrow(/expired/);
  });

  it("stops immediately when the caller aborts", async () => {
    const { impl, calls } = scriptedFetch([{ body: { error: "authorization_pending" } }]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      pollCopilotDeviceFlow(CODE, {
        clientId: "cid",
        fetchImpl: impl,
        signal: controller.signal,
        ...fast,
      }),
    ).rejects.toThrow(/cancelled/);
    expect(calls).toHaveLength(0);
  });
});

describe("resolveGithubClientId", () => {
  it("prefers an explicit id, then the env override, then the built-in", () => {
    const prev = process.env.CODEPILOT_GITHUB_CLIENT_ID;
    try {
      delete process.env.CODEPILOT_GITHUB_CLIENT_ID;
      expect(resolveGithubClientId("explicit")).toBe("explicit");
      expect(resolveGithubClientId()).toMatch(/^Iv1\./);
      process.env.CODEPILOT_GITHUB_CLIENT_ID = "from-env";
      expect(resolveGithubClientId()).toBe("from-env");
    } finally {
      if (prev === undefined) delete process.env.CODEPILOT_GITHUB_CLIENT_ID;
      else process.env.CODEPILOT_GITHUB_CLIENT_ID = prev;
    }
  });
});

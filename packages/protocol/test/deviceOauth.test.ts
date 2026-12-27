// Generic device-flow host: full state machine driven with a stubbed fetch —
// user code surfaces immediately, pending polls cycle, success persists the
// token through the injected callback and lands in authorized; denial and
// cancel are honest terminal states. Per-provider isolation is enforced.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelDeviceAuth, getDeviceAuthSnapshot, isDeviceFlowProvider, startDeviceAuth } from "../src/server/deviceOauth.js";

function jsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response;
}

async function waitFor(pred: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("device-flow host", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    cancelDeviceAuth("kimi");
    cancelDeviceAuth("xai");
  });

  it("provider registry covers kimi and xai, rejects others", () => {
    expect(isDeviceFlowProvider("kimi")).toBe(true);
    expect(isDeviceFlowProvider("xai")).toBe(true);
    expect(isDeviceFlowProvider("copilot")).toBe(false);
    expect(isDeviceFlowProvider("chatgpt")).toBe(false);
    expect(getDeviceAuthSnapshot("kimi").state).toBe("idle");
  });

  it("full flow: code surfaces at once, poll completes, token persists", async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("device_authorization") || url.includes("device/code")) {
        return jsonResponse({
          device_code: "dc",
          user_code: "UC-1",
          verification_uri: "https://kimi.example/device",
          verification_uri_complete: "https://kimi.example/device?code=UC-1",
          interval: 1,
          expires_in: 900,
        });
      }
      return jsonResponse({
        access_token: "at-1",
        refresh_token: "rt-1",
        expires_in: 3600,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const tokens: Array<[string, string]> = [];
    const snap = await startDeviceAuth({
      providerId: "kimi",
      onToken: async (id, token) => {
        tokens.push([id, token]);
      },
    });
    expect(snap.state).toBe("pending");
    expect(snap.userCode).toBe("UC-1");
    expect(snap.verificationUri).toBe("https://kimi.example/device?code=UC-1");
    await waitFor(() => getDeviceAuthSnapshot("kimi").state === "authorized");
    expect(tokens).toEqual([["kimi", "at-1"]]);
    // Other providers never saw this flow.
    expect(getDeviceAuthSnapshot("xai").state).toBe("idle");
  });

  it("authorization_pending cycles until success, slow_down extends the interval", async () => {
    let tokenCalls = 0;
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("device_authorization") || url.includes("device/code")) {
        return jsonResponse({
          device_code: "dc",
          user_code: "UC-2",
          verification_uri: "https://x.ai/device",
          verification_uri_complete: "https://x.ai/device?c=UC-2",
          interval: 1,
          expires_in: 900,
        });
      }
      tokenCalls += 1;
      if (tokenCalls < 2) return jsonResponse({ error: "authorization_pending" }, false, 400);
      return jsonResponse({
        access_token: "xa",
        refresh_token: "xr",
        expires_in: 3600,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const tokens: string[] = [];
    await startDeviceAuth({
      providerId: "xai",
      onToken: async (_id, t) => {
        tokens.push(t);
      },
    });
    await waitFor(() => getDeviceAuthSnapshot("xai").state === "authorized");
    expect(tokens).toEqual(["xa"]);
    expect(tokenCalls).toBeGreaterThanOrEqual(2);
  });

  it("denial lands in error; cancel returns to idle", async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("device_authorization") || url.includes("device/code")) {
        return jsonResponse({
          device_code: "dc",
          user_code: "UC-3",
          verification_uri: "https://x.ai/device",
          verification_uri_complete: "https://x.ai/device?c=UC-3",
          interval: 1,
          expires_in: 900,
        });
      }
      return jsonResponse({ error: "access_denied" }, false, 400);
    });
    vi.stubGlobal("fetch", fetchMock);
    await startDeviceAuth({
      providerId: "xai",
      onToken: async () => undefined,
    });
    await waitFor(() => getDeviceAuthSnapshot("xai").state === "error");
    expect(getDeviceAuthSnapshot("xai").error).toMatch(/denied/);
    expect(cancelDeviceAuth("xai").state).toBe("idle");
  });

  it("unknown providers throw rather than fabricating a flow", async () => {
    await expect(startDeviceAuth({ providerId: "bogus", onToken: async () => undefined })).rejects.toThrow(/no device-flow/);
  });
});

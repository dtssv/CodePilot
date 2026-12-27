// ChatGPT login race: a pasted redirect URL completes the flow even when the
// loopback callback never fires — the remote/headless fallback path. The
// token exchange is stubbed; the loopback server binds a real local port but
// never receives a callback.

import { afterEach, describe, expect, it, vi } from "vitest";
import { loginChatGpt } from "@codepilot/providers/chatgptAuth.js";
import { loadOrCreateDeviceId } from "@codepilot/providers/chatgptStore.js";

describe("loginChatGpt manual paste race", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("pasted redirect URL wins when the loopback never fires", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          access_token: "at",
          refresh_token: "rt",
          expires_in: 3600,
          id_token: "idt",
          scope: "openid chatgpt.tokens.use.direct",
        }),
      }),
    );
    // The paste arrives "from the user" shortly after the flow starts. State
    // is unknown to the test, so extract it from the auth URL the host sees.
    let authUrl = "";
    let resolvePaste!: (text: string) => void;
    const manualCode = new Promise<string>((resolve) => {
      resolvePaste = resolve;
    });
    const flow = loginChatGpt({
      deviceId: loadOrCreateDeviceId(),
      manualCode,
      onAuthUrl: (url) => {
        authUrl = url;
        const state = new URL(url).searchParams.get("state")!;
        queueMicrotask(() => resolvePaste(`http://127.0.0.1:1455/auth/callback?code=pasted-code&state=${state}&client_id=issued-cid`));
      },
    });
    const credential = await flow;
    expect(authUrl).toContain("auth.openai.com");
    expect(credential.access).toBe("at");
    expect(credential.clientId).toBe("issued-cid");
  }, 15_000);

  it("a malformed paste rejects with the parse error, not a hang", async () => {
    vi.stubGlobal("fetch", vi.fn());
    let resolvePaste!: (text: string) => void;
    const manualCode = new Promise<string>((resolve) => {
      resolvePaste = resolve;
    });
    const flow = loginChatGpt({
      deviceId: loadOrCreateDeviceId(),
      manualCode,
      onAuthUrl: () => queueMicrotask(() => resolvePaste("not a url at all")),
    });
    await expect(flow).rejects.toThrow(/full callback URL/);
  }, 15_000);
});

import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { startRedirectListener } from "../src/mcpOAuthCallback.js";

async function start(expectedState = "state-1") {
  // Coverage instrumentation on CI can miss a 50ms redirect window.
  const listener = startRedirectListener(0, expectedState, 2_000);
  if (!listener.server.listening) await once(listener.server, "listening");
  const port = (listener.server.address() as AddressInfo).port;
  return { ...listener, url: `http://127.0.0.1:${port}` };
}

describe("OAuth redirect listener", () => {
  it("captures a matching authorization code", async () => {
    const listener = await start();
    try {
      const response = await fetch(`${listener.url}/callback?code=code-1&state=state-1`);
      expect(response.status).toBe(200);
      expect(await listener.waitForCode).toEqual({
        code: "code-1",
        state: "state-1",
      });
    } finally {
      listener.server.close();
    }
  });

  it("rejects state mismatches as possible CSRF", async () => {
    const listener = await start();
    const outcome = listener.waitForCode.catch((err: unknown) => err);
    try {
      const response = await fetch(`${listener.url}/callback?code=code-1&state=wrong`);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("State mismatch");
      expect(await outcome).toBeInstanceOf(Error);
    } finally {
      listener.server.close();
    }
  });

  it("returns provider errors with escaped HTML", async () => {
    const listener = await start();
    const outcome = listener.waitForCode.catch((err: unknown) => err);
    try {
      const response = await fetch(`${listener.url}/callback?error=access_denied&error_description=${encodeURIComponent("<denied>")}`);
      expect(response.status).toBe(400);
      const body = await response.text();
      expect(body).toContain("&lt;denied&gt;");
      expect(body).not.toContain("<denied>");
      expect(await outcome).toBeInstanceOf(Error);
    } finally {
      listener.server.close();
    }
  });

  it("answers missing-code callbacks without settling the wait before timeout", async () => {
    const listener = await start();
    let settled = false;
    const outcome = listener.waitForCode.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    try {
      const response = await fetch(`${listener.url}/callback`);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("Missing code");
      expect(settled).toBe(false);
    } finally {
      listener.server.close();
    }
    await outcome;
    expect(settled).toBe(true);
  });
});

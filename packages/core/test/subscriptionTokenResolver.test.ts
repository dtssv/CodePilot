// Subscription token resolver: the request-time credential path. Bundles
// expiring inside long sessions must refresh single-flighted — refresh-token
// rotation makes a parallel-refresh loser permanently invalid — and a refresh
// failure must degrade to the previous token, never fail the call.

import { describe, expect, it } from "vitest";
import { subscriptionTokenResolver, subscriptionFamilyFor } from "@codepilot/providers/chatgptRefresh.js";

function familyFixture(opts: { expiring: boolean }) {
  const state = {
    bundle: { access: "stale-token", expiresAt: 0 } as { access: string; expiresAt: number } | undefined,
    refreshes: 0,
    failRefresh: false,
  };
  const family = {
    load: () => state.bundle,
    isExpiring: () => opts.expiring,
    refresh: async (b: { access: string; expiresAt: number }) => {
      state.refreshes++;
      await new Promise((r) => setTimeout(r, 5));
      if (state.failRefresh) throw new Error("network down");
      return { ...b, access: "fresh-token" };
    },
    save: (b: { access: string; expiresAt: number }) => {
      state.bundle = b;
    },
  };
  return { state, family };
}

describe("subscriptionTokenResolver", () => {
  it("returns the stored token when not expiring — no refresh", async () => {
    const { state, family } = familyFixture({ expiring: false });
    const resolve = subscriptionTokenResolver(family);
    expect(await resolve()).toBe("stale-token");
    expect(state.refreshes).toBe(0);
  });

  it("refreshes an expiring bundle and returns the fresh token", async () => {
    const { state, family } = familyFixture({ expiring: true });
    const resolve = subscriptionTokenResolver(family);
    expect(await resolve()).toBe("fresh-token");
    expect(state.refreshes).toBe(1);
    expect(state.bundle?.access).toBe("fresh-token");
  });

  it("concurrent resolutions share one refresh flight", async () => {
    const { state, family } = familyFixture({ expiring: true });
    const resolve = subscriptionTokenResolver(family);
    const results = await Promise.all([resolve(), resolve(), resolve()]);
    expect(results).toEqual(["fresh-token", "fresh-token", "fresh-token"]);
    expect(state.refreshes).toBe(1);
  });

  it("refresh failure degrades to the previous token rather than failing", async () => {
    const { state, family } = familyFixture({ expiring: true });
    state.failRefresh = true;
    const resolve = subscriptionTokenResolver(family);
    expect(await resolve()).toBe("stale-token");
  });

  it("nothing stored resolves undefined (static-key fallback)", async () => {
    const { state, family } = familyFixture({ expiring: true });
    state.bundle = undefined;
    const resolve = subscriptionTokenResolver(family);
    expect(await resolve()).toBeUndefined();
  });
});

describe("subscriptionFamilyFor", () => {
  it("knows the subscription preset ids and nothing else", () => {
    expect(subscriptionFamilyFor("openai")).toBeDefined();
    expect(subscriptionFamilyFor("kimi")).toBeDefined();
    expect(subscriptionFamilyFor("xai")).toBeDefined();
    expect(subscriptionFamilyFor("anthropic")).toBeUndefined();
    expect(subscriptionFamilyFor(undefined)).toBeUndefined();
  });
});

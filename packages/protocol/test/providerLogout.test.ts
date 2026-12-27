// provider/logout: credential removal round-trips server-side; truthful when
// nothing was stored.

import { describe, expect, it } from "vitest";
import { clearProviderCredential, upsertUserProvider, type ProviderPreset } from "@codepilot/core";
import { handleProviderLogout } from "../src/server/handlers/copilotAuth.js";
import type { ServerContext } from "../src/server/context.js";

describe("provider/logout RPC", () => {
  const ctx = { initialized: true } as unknown as ServerContext;

  it("removes a stored credential and reports removed: true", async () => {
    await upsertUserProvider("copilot", {
      provider: "copilot",
      apiKey: "tok",
    } as ProviderPreset);
    const res = await handleProviderLogout(ctx, { providerId: "copilot" });
    expect(res.removed).toBe(true);
    // second call is the truthful no-op
    const again = await handleProviderLogout(ctx, { providerId: "copilot" });
    expect(again.removed).toBe(false);
    await clearProviderCredential("copilot");
  });

  it("defaults the provider id to copilot", async () => {
    await upsertUserProvider("copilot", {
      provider: "copilot",
      apiKey: "tok",
    } as ProviderPreset);
    const res = await handleProviderLogout(ctx, {});
    expect(res.removed).toBe(true);
    await clearProviderCredential("copilot");
  });
});

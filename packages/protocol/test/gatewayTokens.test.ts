/**
 * Gateway token handlers: minting retains the plaintext so the settings panel
 * can show and re-copy it later, while `gateway/get` keeps returning hints only
 * and authentication keeps comparing hashes.
 *
 * The user config file is mocked — a test must never touch ~/.codepilot.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state: { raw: Record<string, unknown> } = { raw: {} };

vi.mock("@codepilot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@codepilot/core")>();
  return {
    ...actual,
    readUserConfigFile: vi.fn(async () => ({
      raw: state.raw,
      path: "/tmp/config.json",
    })),
    writeUserConfigFile: vi.fn(async (raw: Record<string, unknown>) => {
      state.raw = raw;
      return "/tmp/config.json";
    }),
    loadConfigWithSources: vi.fn(async () => ({
      config: state.raw,
      sources: [],
    })),
  };
});

const { handleGatewayGet, handleGatewaySet, handleGatewayTokenCreate, handleGatewayTokenReveal, handleGatewayTokenRevoke } = await import(
  "../src/server/handlers/gateway.js"
);

const ctx = { initialized: true, defaultCwd: "/tmp" } as never;

beforeEach(() => {
  state.raw = {};
});

describe("gateway token handlers", () => {
  it("retains the plaintext at mint so it can be revealed later", async () => {
    const created = await handleGatewayTokenCreate(ctx, { label: "laptop" });
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    // What lands in the config block is the plaintext field, which
    // `writeUserConfigFile` encrypts on the way to disk.
    const stored = (state.raw.gateway as { tokens: { token?: string; hash: string }[] }).tokens[0]!;
    expect(stored.token).toBe(created.token);
    expect(stored.hash).toMatch(/^sha256:[0-9a-f]{64}$/);

    const revealed = await handleGatewayTokenReveal(ctx, { id: created.id });
    expect(revealed.token).toBe(created.token);
  });

  it("never leaks the plaintext through gateway/get", async () => {
    const created = await handleGatewayTokenCreate(ctx, {});
    const view = await handleGatewayGet(ctx);
    const row = view.tokens.find((t) => t.id === created.id)!;
    expect(row.hasPlaintext).toBe(true);
    expect(row.hint).toBe(created.token.slice(-4));
    expect(JSON.stringify(view)).not.toContain(created.token);
  });

  it("keeps the plaintext across an unrelated settings save", async () => {
    const created = await handleGatewayTokenCreate(ctx, {});
    const view = await handleGatewayGet(ctx);
    // The UI round-trips the redacted view; the handler restores hash + token.
    await handleGatewaySet(ctx, { gateway: { ...view, enabled: false } });
    const stored = (state.raw.gateway as { tokens: { token?: string }[] }).tokens[0]!;
    expect(stored.token).toBe(created.token);
    const revealed = await handleGatewayTokenReveal(ctx, { id: created.id });
    expect(revealed.token).toBe(created.token);
  });

  it("reports a pre-retention token as un-revealable instead of inventing one", async () => {
    state.raw = {
      gateway: {
        tokens: [
          {
            id: "tok_old",
            hash: `sha256:${"0".repeat(64)}`,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    };
    const view = await handleGatewayGet(ctx);
    expect(view.tokens[0]!.hasPlaintext).toBe(false);
    await expect(handleGatewayTokenReveal(ctx, { id: "tok_old" })).rejects.toThrow(/minted before/);
  });

  it("refuses to reveal an unknown or deleted token", async () => {
    const created = await handleGatewayTokenCreate(ctx, {});
    await expect(handleGatewayTokenReveal(ctx, { id: "tok_missing" })).rejects.toThrow(/unknown token/);

    await handleGatewayTokenRevoke(ctx, { id: created.id });
    // Revoking deletes the entry: no greyed-out rows accumulate in the panel.
    const view = await handleGatewayGet(ctx);
    expect(view.tokens).toHaveLength(0);
    expect((state.raw.gateway as { tokens: unknown[] }).tokens).toHaveLength(0);
    await expect(handleGatewayTokenReveal(ctx, { id: created.id })).rejects.toThrow(/unknown token/);
  });

  it("leaves other tokens untouched when one is revoked", async () => {
    const keep = await handleGatewayTokenCreate(ctx, { label: "keep" });
    const drop = await handleGatewayTokenCreate(ctx, { label: "drop" });
    await handleGatewayTokenRevoke(ctx, { id: drop.id });
    const view = await handleGatewayGet(ctx);
    expect(view.tokens.map((t) => t.id)).toEqual([keep.id]);
    await expect(handleGatewayTokenReveal(ctx, { id: keep.id })).resolves.toMatchObject({ id: keep.id });
  });

  it("mints tokens that never expire unless a lifetime is asked for", async () => {
    const forever = await handleGatewayTokenCreate(ctx, {});
    expect(forever.gateway.tokens.find((t) => t.id === forever.id)!.expiresAt).toBeUndefined();

    // 0 / negative / garbage all mean "no expiry" rather than "expired now".
    for (const bad of [0, -5, Number.NaN]) {
      const t = await handleGatewayTokenCreate(ctx, { expiresInDays: bad });
      expect(t.gateway.tokens.find((row) => row.id === t.id)!.expiresAt).toBeUndefined();
    }
  });

  it("records the expiry instant when a lifetime is given", async () => {
    const before = Date.now();
    const created = await handleGatewayTokenCreate(ctx, { expiresInDays: 7 });
    const row = created.gateway.tokens.find((t) => t.id === created.id)!;
    expect(row.expiresAt).toBeDefined();
    const at = Date.parse(row.expiresAt!);
    const sevenDays = 7 * 86_400_000;
    expect(at).toBeGreaterThanOrEqual(before + sevenDays);
    expect(at).toBeLessThanOrEqual(Date.now() + sevenDays + 5_000);

    // The expiry survives a settings round-trip, so re-saving the panel does
    // not silently upgrade a short-lived token to a permanent one.
    const view = await handleGatewayGet(ctx);
    await handleGatewaySet(ctx, { gateway: { ...view, enabled: false } });
    const stored = (state.raw.gateway as { tokens: { expiresAt?: string }[] }).tokens[0]!;
    expect(stored.expiresAt).toBe(row.expiresAt);
  });
});

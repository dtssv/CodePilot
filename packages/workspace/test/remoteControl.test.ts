import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  listRemoteGrants,
  mintRemotePairing,
  redeemRemotePairing,
  remoteControlStorePath,
  resolveRemoteGrant,
  revokeAllRemoteControl,
  revokeRemoteGrant,
} from "@codepilot/workspace/remoteControl.js";
import { afterEach, describe, expect, it } from "vitest";

describe("remoteControl one-time pairing", () => {
  afterEach(async () => {
    await revokeAllRemoteControl();
  });

  it("mints and redeems once only", async () => {
    const minted = await mintRemotePairing({
      serveUrl: "http://127.0.0.1:18765",
      cwd: mkdtempSync(join(tmpdir(), "rc-")),
    });
    expect(minted.code).toMatch(/^[a-f0-9]+$/);
    expect(minted.qrPayload).toContain("code=");
    expect(minted.qrPayload).toContain("s=");

    const url = new URL(minted.url);
    const code = url.searchParams.get("code")!;
    const secret = url.searchParams.get("s")!;
    const first = await redeemRemotePairing(code, secret);
    expect(first.grant.token.length).toBeGreaterThan(20);
    expect(first.grant.caps).toContain("prompt");

    await expect(redeemRemotePairing(code, secret)).rejects.toThrow(/already-used|Invalid/i);
    void homedir;
  });

  it("authorizes multiple workspaces (active first, deduped)", async () => {
    const a = mkdtempSync(join(tmpdir(), "rc-a-"));
    const b = mkdtempSync(join(tmpdir(), "rc-b-"));
    const minted = await mintRemotePairing({
      serveUrl: "http://127.0.0.1:18765",
      cwd: a,
      // Include a duplicate of the active cwd and an extra; both are normalized.
      cwds: [a, b],
    });
    const url = new URL(minted.url);
    const redeemed = await redeemRemotePairing(url.searchParams.get("code")!, url.searchParams.get("s")!);
    expect(redeemed.cwd).toBe(a);
    expect(redeemed.cwds).toEqual([a, b]);
    expect(redeemed.grant.cwds).toEqual([a, b]);
  });

  it("defaults cwds to the single bound workspace", async () => {
    const a = mkdtempSync(join(tmpdir(), "rc-single-"));
    const minted = await mintRemotePairing({
      serveUrl: "http://127.0.0.1:18765",
      cwd: a,
    });
    const url = new URL(minted.url);
    const redeemed = await redeemRemotePairing(url.searchParams.get("code")!, url.searchParams.get("s")!);
    expect(redeemed.cwds).toEqual([a]);
  });

  it("allows only one winner when a pairing is redeemed concurrently", async () => {
    const minted = await mintRemotePairing({
      serveUrl: "http://127.0.0.1:18765",
      cwd: mkdtempSync(join(tmpdir(), "rc-race-")),
    });
    const url = new URL(minted.url);
    const code = url.searchParams.get("code")!;
    const secret = url.searchParams.get("s")!;
    const results = await Promise.allSettled([redeemRemotePairing(code, secret), redeemRemotePairing(code, secret)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("lists active devices and revokes one without affecting the others", async () => {
    const a = mkdtempSync(join(tmpdir(), "rc-dev-a-"));
    const minted = await mintRemotePairing({ serveUrl: "http://127.0.0.1:18765", cwd: a });
    const url = new URL(minted.url);
    const { grant } = await redeemRemotePairing(url.searchParams.get("code")!, url.searchParams.get("s")!);
    const devices = await listRemoteGrants();
    expect(devices).toHaveLength(1);
    expect(devices[0]!.id).toBe(grant.id);
    expect(JSON.stringify(devices)).not.toContain(grant.token);
    await expect(resolveRemoteGrant(grant.token)).resolves.toMatchObject({ id: grant.id });
    await expect(revokeRemoteGrant(devices[0]!.id)).resolves.toBe(true);
    await expect(resolveRemoteGrant(grant.token)).resolves.toBeNull();
    await expect(revokeRemoteGrant(devices[0]!.id)).resolves.toBe(false);
  });

  it("handles a corrupt store explicitly instead of resetting it", async () => {
    writeFileSync(remoteControlStorePath(), "{not json", "utf-8");
    await expect(mintRemotePairing({ serveUrl: "http://127.0.0.1:18765", cwd: mkdtempSync(join(tmpdir(), "rc-corrupt-")) })).rejects.toThrow(/corrupt/i);
    await expect(resolveRemoteGrant("any-token")).rejects.toThrow(/corrupt/i);
  });

  it.skipIf(process.platform === "win32")("writes the credential store with owner-only permissions", async () => {
    await mintRemotePairing({
      serveUrl: "http://127.0.0.1:18765",
      cwd: mkdtempSync(join(tmpdir(), "rc-mode-")),
    });
    expect(statSync(remoteControlStorePath()).mode & 0o777).toBe(0o600);
  });
});

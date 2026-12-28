// Direct pins for the OAuth credential persistence mechanics, exercised
// through the kimi veneer: the shared store module is deliberately private
// to the providers package (not in its exports map), so these pins observe
// the security invariants (owner-only file mode, validation-on-read,
// truthful sign-out) through the thinnest public veneer — a vendor veneer
// cannot weaken them, and these pins fail if the mechanics ever do.

import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveKimiCredential, loadKimiCredential, clearKimiCredential } from "@codepilot/providers/kimiStore.js";

// The kimi veneer is a pure delegation over the shared mechanics — the
// thinnest public surface through which the invariants are observable.
function veneer() {
  return {
    save: (c: { access: string; refresh: string; expiresAt: number }) => saveKimiCredential(c),
    load: () => loadKimiCredential(),
    clear: () => clearKimiCredential(),
  };
}

describe("oauth credential persistence mechanics (via the kimi veneer)", () => {
  let home = "";
  afterEach(() => {
    vi.unstubAllEnvs();
    if (home) rmSync(home, { recursive: true, force: true });
    home = "";
  });

  function setup() {
    home = mkdtempSync(join(tmpdir(), "ocs-"));
    vi.stubEnv("CODEPILOT_CONFIG_HOME", home);
    return veneer();
  }

  it("writes the credential file owner-only (0600)", () => {
    const s = setup();
    s.save({ access: "a", refresh: "r", expiresAt: 1 });
    const mode = statSync(join(home, "kimi-oauth.json")).mode & 0o777;
    if (process.platform !== "win32") expect(mode).toBe(0o600);
    expect(readFileSync(join(home, "kimi-oauth.json"), "utf-8")).not.toContain('"access"');
  });

  it("round-trips a valid credential", () => {
    const s = setup();
    s.save({ access: "a", refresh: "r", expiresAt: 123 });
    expect(s.load()).toEqual({ access: "a", refresh: "r", expiresAt: 123 });
  });

  it("rejects a credential missing any of the token triple", () => {
    const s = setup();
    writeFileSync(join(home, "kimi-oauth.json"), JSON.stringify({ access: "a", refresh: "r" }), "utf-8");
    expect(s.load()).toBeUndefined();
    writeFileSync(join(home, "kimi-oauth.json"), JSON.stringify({ access: 1, refresh: "r", expiresAt: 2 }), "utf-8");
    expect(s.load()).toBeUndefined();
  });

  it("corrupt JSON reads as absent, never throws", () => {
    const s = setup();
    writeFileSync(join(home, "kimi-oauth.json"), "{ nope", "utf-8");
    expect(s.load()).toBeUndefined();
  });

  it("non-object JSON reads as absent", () => {
    const s = setup();
    writeFileSync(join(home, "kimi-oauth.json"), JSON.stringify("just a string"), "utf-8");
    expect(s.load()).toBeUndefined();
  });

  it("clear is truthful: false when nothing stored, true when it removed something", async () => {
    const s = setup();
    expect(await s.clear()).toBe(false);
    s.save({ access: "a", refresh: "r", expiresAt: 1 });
    expect(await s.clear()).toBe(true);
    expect(s.load()).toBeUndefined();
    expect(await s.clear()).toBe(false);
  });

  it("save creates the config home when missing", () => {
    home = mkdtempSync(join(tmpdir(), "ocs-"));
    vi.stubEnv("CODEPILOT_CONFIG_HOME", join(home, "notyet"));
    saveKimiCredential({ access: "a", refresh: "r", expiresAt: 1 });
    const onDisk = JSON.parse(readFileSync(join(home, "notyet", "kimi-oauth.json"), "utf-8")) as { enc?: string; access?: string };
    expect(onDisk.access).toBeUndefined();
    expect(onDisk.enc?.startsWith("cpenc:v3:")).toBe(true);
    expect(loadKimiCredential()).toEqual({
      access: "a",
      refresh: "r",
      expiresAt: 1,
    });
  });
});

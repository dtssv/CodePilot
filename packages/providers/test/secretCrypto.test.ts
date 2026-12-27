// Asymmetric secret encryption for ~/.codepilot/config.json apiKeys.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, mkdir } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import {
  SECRET_PREFIX,
  isEncryptedSecret,
  encryptSecret,
  decryptSecret,
  encryptSecretFields,
  decryptSecretFields,
  _resetSecretCryptoCacheForTests,
} from "@codepilot/trust/secretCrypto.js";
import { writeUserConfigFile, readUserConfigFile } from "../src/providerCatalog.js";

describe("secretCrypto", () => {
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;
  let prevCodepilotHome: string | undefined;
  let home: string;

  beforeEach(async () => {
    _resetSecretCryptoCacheForTests();
    home = await mkdtemp(join(tmpdir(), "cp-secrets-"));
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
    prevCodepilotHome = process.env.CODEPILOT_HOME;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.CODEPILOT_HOME = home;
    // Also cover macOS where Node may use USERPROFILE / HOMEPATH differently —
    // secretCrypto uses os.homedir() which reads HOME on Unix.
    await mkdir(join(home, ".codepilot"), { recursive: true });
  });

  afterEach(async () => {
    _resetSecretCryptoCacheForTests();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevCodepilotHome === undefined) delete process.env.CODEPILOT_HOME;
    else process.env.CODEPILOT_HOME = prevCodepilotHome;
    await rm(home, { recursive: true, force: true });
  });

  it("round-trips a plaintext apiKey", async () => {
    const enc = await encryptSecret("sk-test-secret-value");
    expect(isEncryptedSecret(enc)).toBe(true);
    expect(enc.startsWith(SECRET_PREFIX)).toBe(true);
    expect(enc).not.toContain("sk-test");
    expect(await decryptSecret(enc)).toBe("sk-test-secret-value");
  });

  it("round-trips an arbitrarily long secret", async () => {
    const long = `sk-${"x".repeat(500)}`;
    const enc = await encryptSecret(long);
    expect(await decryptSecret(enc)).toBe(long);
  });

  it("is idempotent for already-encrypted values", async () => {
    const enc = await encryptSecret("sk-abc");
    expect(await encryptSecret(enc)).toBe(enc);
  });

  it("encryptSecretFields walks providers and leaves other keys alone", async () => {
    const raw = {
      provider: "openai",
      apiKey: "sk-top",
      providers: {
        work: { provider: "openai", apiKey: "sk-work", model: "gpt-x" },
      },
      model: "gpt-x",
    };
    const { value, changed } = await encryptSecretFields(raw);
    expect(changed).toBe(true);
    const v = value as typeof raw;
    expect(isEncryptedSecret(v.apiKey)).toBe(true);
    expect(isEncryptedSecret(v.providers.work.apiKey)).toBe(true);
    expect(v.providers.work.model).toBe("gpt-x");
    const back = (await decryptSecretFields(v)) as typeof raw;
    expect(back.apiKey).toBe("sk-top");
    expect(back.providers.work.apiKey).toBe("sk-work");
  });

  it("writeUserConfigFile stores ciphertext and readUserConfigFile returns plaintext", async () => {
    // homedir() must point at our temp home — skip if os.homedir ignores HOME
    // (rare); still assert encrypt path via write + direct file read.
    if (homedir() !== home) {
      // Force via writing secrets under real path is unsafe in CI; just unit the crypto.
      return;
    }
    await writeUserConfigFile({
      providers: {
        p1: { provider: "openai", apiKey: "p1_sk_plain", model: "m" },
      },
    });
    const onDisk = JSON.parse(await readFile(join(home, ".codepilot", "config.json"), "utf-8")) as { providers: { p1: { apiKey: string } } };
    expect(isEncryptedSecret(onDisk.providers.p1.apiKey)).toBe(true);
    expect(onDisk.providers.p1.apiKey).not.toContain("p1_sk_plain");

    const { raw } = await readUserConfigFile();
    const providers = raw.providers as Record<string, { apiKey?: string }>;
    expect(providers.p1?.apiKey).toBe("p1_sk_plain");
  });
});

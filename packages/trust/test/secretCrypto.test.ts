import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { constants, createCipheriv, generateKeyPairSync, publicEncrypt, randomBytes } from "node:crypto";
import {
  SECRET_PREFIX,
  SecretKeyError,
  decryptSecret,
  encryptSecret,
  encryptSecretFields,
  decryptSecretFields,
  secretStorageKind,
  _createPlatformKeychainBackendForTests,
  _resetSecretCryptoCacheForTests,
  _setKeychainBackendForTests,
  type KeychainBackend,
} from "@codepilot/trust/secretCrypto.js";

describe("secretCrypto envelope", () => {
  const home = () => process.env.CODEPILOT_HOME!;
  const master = () => join(home(), ".codepilot", "secrets", "master.key");

  beforeEach(async () => {
    _resetSecretCryptoCacheForTests();
    await mkdir(join(home(), ".codepilot"), { recursive: true });
  });

  afterEach(() => {
    _resetSecretCryptoCacheForTests();
  });

  it("round-trips secrets of any length", async () => {
    const short = await encryptSecret("sk-short");
    const long = "k".repeat(4000);
    const encLong = await encryptSecret(long);
    expect(short.startsWith(SECRET_PREFIX)).toBe(true);
    expect(await decryptSecret(short)).toBe("sk-short");
    expect(await decryptSecret(encLong)).toBe(long);
  });

  it("writes the envelope key owner-only", async () => {
    await encryptSecret("sk-mode");
    expect(existsSync(master())).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(master()).mode & 0o777).toBe(0o600);
    }
  });

  it("does not mint a new key when the existing key file cannot be read", async () => {
    const enc = await encryptSecret("sk-keep");
    const before = await readFile(master());
    _resetSecretCryptoCacheForTests();
    if (process.platform !== "win32") {
      await chmod(master(), 0o000);
      await expect(decryptSecret(enc)).rejects.toThrow(/unreadable|decrypt/i);
      await chmod(master(), 0o600);
    } else {
      await writeFile(master(), Buffer.alloc(0));
      _resetSecretCryptoCacheForTests();
      await expect(decryptSecret(enc)).rejects.toThrow(/corrupt|decrypt/i);
      await writeFile(master(), before);
    }
    _resetSecretCryptoCacheForTests();
    expect(Buffer.compare(await readFile(master()), before)).toBe(0);
    expect(await decryptSecret(enc)).toBe("sk-keep");
  });

  it("rewrites legacy and plaintext fields through encryptSecretFields", async () => {
    const { value, changed } = await encryptSecretFields({
      apiKey: "plain-key",
      model: "m",
    });
    expect(changed).toBe(true);
    const enc = (value as { apiKey: string }).apiKey;
    expect(enc.startsWith("cpenc:v3:")).toBe(true);
    const back = (await decryptSecretFields(value)) as { apiKey: string };
    expect(back.apiKey).toBe("plain-key");
  });
});

describe("secretCrypto keychain backend", () => {
  const home = () => process.env.CODEPILOT_HOME!;
  const secretsDir = () => join(home(), ".codepilot", "secrets");
  const master = () => join(secretsDir(), "master.key");

  beforeEach(async () => {
    _resetSecretCryptoCacheForTests();
    rmSync(secretsDir(), { recursive: true, force: true });
    await mkdir(join(home(), ".codepilot"), { recursive: true });
  });

  afterEach(() => {
    _resetSecretCryptoCacheForTests();
  });

  function memoryKeychain(): { backend: KeychainBackend; stored: Map<string, Buffer>; writes: () => number } {
    const stored = new Map<string, Buffer>();
    let writeCount = 0;
    return {
      stored,
      writes: () => writeCount,
      backend: {
        read: (account) => stored.get(account),
        write: (account, key) => {
          writeCount++;
          stored.set(account, Buffer.from(key));
          return true;
        },
      },
    };
  }

  it("keeps a generated key in the keychain without creating master.key", async () => {
    const chain = memoryKeychain();
    _setKeychainBackendForTests(chain.backend);
    const enc = await encryptSecret("sk-keychain");
    expect(enc.startsWith(SECRET_PREFIX)).toBe(true);
    expect(secretStorageKind()).toBe("keychain");
    expect(chain.stored.size).toBe(1);
    expect(chain.stored.get([...chain.stored.keys()][0]!)?.length).toBe(32);
    expect(existsSync(master())).toBe(false);
    expect(existsSync(secretsDir())).toBe(false);
    expect(await decryptSecret(enc)).toBe("sk-keychain");

    _resetSecretCryptoCacheForTests();
    _setKeychainBackendForTests(chain.backend);
    expect(await decryptSecret(enc)).toBe("sk-keychain");
  });

  it("reads an existing key from the keychain without rewriting an existing master.key", async () => {
    const key = randomBytes(32);
    let writes = 0;
    _setKeychainBackendForTests({
      read: () => key,
      write: () => {
        writes++;
        return true;
      },
    });
    await mkdir(secretsDir(), { recursive: true });
    await writeFile(master(), "untouched");
    const enc = await encryptSecret("sk-existing");
    expect(writes).toBe(0);
    expect(await readFile(master(), "utf8")).toBe("untouched");
    expect(secretStorageKind()).toBe("keychain");
    expect(await decryptSecret(enc)).toBe("sk-existing");
  });

  it("falls back to an owner-only master.key when the keychain write fails", async () => {
    _setKeychainBackendForTests({ read: () => undefined, write: () => false });
    const enc = await encryptSecret("sk-fallback");
    expect(secretStorageKind()).toBe("file");
    expect(existsSync(master())).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(master()).mode & 0o777).toBe(0o600);
    }
    expect(await decryptSecret(enc)).toBe("sk-fallback");

    _resetSecretCryptoCacheForTests();
    _setKeychainBackendForTests({ read: () => undefined, write: () => false });
    expect(await decryptSecret(enc)).toBe("sk-fallback");
  });

  it("fails closed on a keychain read error without minting master.key", async () => {
    _setKeychainBackendForTests({
      read: () => {
        throw new SecretKeyError("OS keychain read failed: locked");
      },
      write: () => true,
    });
    await expect(encryptSecret("sk-read-error")).rejects.toThrow(/OS keychain read failed/);
    expect(existsSync(master())).toBe(false);
  });

  it("uses an existing master.key on a keychain read error without rewriting it", async () => {
    const enc = await encryptSecret("sk-existing-file");
    const before = await readFile(master());
    _resetSecretCryptoCacheForTests();
    _setKeychainBackendForTests({
      read: () => {
        throw new SecretKeyError("OS keychain read failed: locked");
      },
      write: () => true,
    });
    expect(await decryptSecret(enc)).toBe("sk-existing-file");
    expect(secretStorageKind()).toBe("file");
    expect(Buffer.compare(await readFile(master()), before)).toBe(0);
  });

  it("builds macOS security commands and maps not-found to absence", () => {
    const key = randomBytes(32);
    const calls: Array<{ command: string; args: string[]; input?: string | undefined }> = [];
    const backend = _createPlatformKeychainBackendForTests("darwin", (command, args, opts) => {
      calls.push({ command, args, input: opts.input });
      if (args[0] === "find-generic-password") return `${key.toString("base64")}\n`;
      return "";
    })!;
    expect(backend.read("acct")).toEqual(key);
    expect(backend.write("acct", key)).toBe(true);
    expect(calls[0]).toMatchObject({
      command: "security",
      args: ["find-generic-password", "-a", "acct", "-s", "codepilot-master", "-w"],
    });
    expect(calls[1]).toMatchObject({
      command: "security",
      args: ["add-generic-password", "-U", "-a", "acct", "-s", "codepilot-master", "-w", key.toString("base64")],
    });

    const missing = _createPlatformKeychainBackendForTests("darwin", () => {
      throw Object.assign(new Error("not found"), { status: 44 });
    })!;
    expect(missing.read("acct")).toBeUndefined();
    const failed = _createPlatformKeychainBackendForTests("darwin", () => {
      throw Object.assign(new Error("denied"), { status: 36 });
    })!;
    expect(() => failed.read("acct")).toThrow(/OS keychain read failed/);
    expect(
      _createPlatformKeychainBackendForTests("darwin", () => {
        throw new Error("denied");
      })!.write("acct", key),
    ).toBe(false);
  });

  it("builds Linux secret-tool commands and maps lookup-miss to absence", () => {
    const key = randomBytes(32);
    const calls: Array<{ command: string; args: string[]; input?: string | undefined }> = [];
    const backend = _createPlatformKeychainBackendForTests("linux", (command, args, opts) => {
      calls.push({ command, args, input: opts.input });
      if (args[0] === "lookup") return key.toString("base64");
      return "";
    })!;
    expect(backend.read("acct")).toEqual(key);
    expect(backend.write("acct", key)).toBe(true);
    expect(calls[0]).toMatchObject({
      command: "secret-tool",
      args: ["lookup", "service", "codepilot-master", "account", "acct"],
    });
    expect(calls[1]).toMatchObject({
      command: "secret-tool",
      args: ["store", "--label", "codepilot-master", "service", "codepilot-master", "account", "acct"],
      input: key.toString("base64"),
    });

    const missing = _createPlatformKeychainBackendForTests("linux", () => {
      throw Object.assign(new Error("not found"), { status: 1 });
    })!;
    expect(missing.read("acct")).toBeUndefined();
    const failed = _createPlatformKeychainBackendForTests("linux", () => {
      throw Object.assign(new Error("locked"), { status: 2 });
    })!;
    expect(() => failed.read("acct")).toThrow(/OS keychain read failed/);
  });

  it("builds Windows PowerShell PasswordVault commands and fails closed on read errors", () => {
    const key = randomBytes(32);
    const calls: Array<{ command: string; args: string[] }> = [];
    const backend = _createPlatformKeychainBackendForTests("win32", (command, args) => {
      calls.push({ command, args });
      if (args.join(" ").includes("Retrieve")) return key.toString("base64");
      return "";
    })!;
    expect(backend.read("a'b")).toEqual(key);
    expect(backend.write("a'b", key)).toBe(true);
    expect(calls[0]?.command).toBe("powershell.exe");
    expect(calls[0]?.args[0]).toBe("-NoProfile");
    expect(calls[0]?.args[2]).toContain("Retrieve");
    expect(calls[1]?.args[2]).toContain("PasswordCredential");

    const failed = _createPlatformKeychainBackendForTests("win32", () => {
      throw new Error("powershell missing");
    })!;
    expect(() => failed.read("acct")).toThrow(/OS keychain read failed/);
    expect(failed.write("acct", key)).toBe(false);
  });

  it("decrypts legacy v1/v2 blobs and current v3 envelopes", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await mkdir(secretsDir(), { recursive: true });
    await writeFile(join(secretsDir(), "private.pem"), privateKey.export({ type: "pkcs8", format: "pem" }));

    const v1 =
      "cpenc:v1:" +
      publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from("legacy-v1")).toString("base64");
    expect(await decryptSecret(v1)).toBe("legacy-v1");

    const aesKey = randomBytes(32);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
    const ciphertext = Buffer.concat([cipher.update("legacy-v2", "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const wrapped = publicEncrypt({ key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, aesKey).toString("base64");
    const v2 = `cpenc:v2:${wrapped}:${iv.toString("base64")}:${tag.toString("base64")}:${ciphertext.toString("base64")}`;
    expect(await decryptSecret(v2)).toBe("legacy-v2");

    const v3 = await encryptSecret("current-v3");
    expect(v3.startsWith("cpenc:v3:")).toBe(true);
    expect(await decryptSecret(v3)).toBe("current-v3");
  });
});

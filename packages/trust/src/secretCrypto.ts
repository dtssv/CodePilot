/**
 * Envelope encryption for secrets persisted under the user config home.
 *
 * A 32-byte master key lives in the OS keychain when one is available, and
 * otherwise in `~/.codepilot/secrets/master.key` (mode 0600). Values are
 * stored as `cpenc:v3:<iv>:<tag>:<ciphertext>`. Older RSA blobs (`v1`/`v2`)
 * still decrypt with the legacy keypair when that keypair is readable; a
 * failed read never mints a replacement key.
 *
 * In-memory config always holds plaintext after load; only the on-disk form
 * is ciphertext.
 */

import { createCipheriv, createDecipheriv, privateDecrypt, randomBytes, constants } from "node:crypto";
import { execFileSync } from "node:child_process";
import { access, chmod, mkdir, readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeSensitiveFile, writeSensitiveFileSync } from "@codepilot/platform/sensitiveWrite.js";

export const SECRET_PREFIX = "cpenc:v3:";
export const SECRET_LARGE_PREFIX = "cpenc:v3:";
const LEGACY_PREFIX = "cpenc:v1:";
const LEGACY_LARGE_PREFIX = "cpenc:v2:";

const KEYCHAIN_SERVICE = "codepilot-master";

export class SecretKeyError extends Error {
  readonly code = "SECRET_KEY_UNREADABLE";
  constructor(message: string) {
    super(message);
    this.name = "SecretKeyError";
  }
}

function homeRoot(): string {
  return process.env.CODEPILOT_HOME?.trim() || homedir();
}

const SECRETS_DIR = (): string => join(homeRoot(), ".codepilot", "secrets");
const MASTER_PATH = (): string => join(SECRETS_DIR(), "master.key");
const PRIVATE_PATH = (): string => join(SECRETS_DIR(), "private.pem");
const PUBLIC_PATH = (): string => join(SECRETS_DIR(), "public.pem");

let cachedMaster: Buffer | undefined;
let pendingMasterLoad: Promise<Buffer> | undefined;
let cachedLegacyPrivate: string | undefined;
let storageKind: "keychain" | "file" | undefined;
let usedFileFallback = false;

/** Injectable OS keychain operations. Tests can supply a fake backend so no
 * host keychain is read or written, and platform backends can be exercised
 * through {@link _createPlatformKeychainBackendForTests}. */
export interface KeychainBackend {
  read(account: string): Buffer | undefined;
  write(account: string, key: Buffer): boolean;
}

/** Injected CLI executor for a platform keychain backend. */
export type KeychainCommandRunner = (command: string, args: string[], opts: { input?: string | undefined; timeout: number }) => string;

let keychainOverride: KeychainBackend | undefined;

function defaultKeychainRunner(command: string, args: string[], opts: { input?: string | undefined; timeout: number }): string {
  const result = execFileSync(command, args, {
    encoding: "utf8",
    timeout: opts.timeout,
    stdio: opts.input === undefined ? ["ignore", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
    ...(opts.input === undefined ? {} : { input: opts.input }),
  });
  return String(result);
}

function decodeKeychainKey(out: string): Buffer | undefined {
  const key = Buffer.from(out.trim(), "base64");
  return key.length === 32 ? key : undefined;
}

function keychainReadError(err: unknown): SecretKeyError {
  return new SecretKeyError(`OS keychain read failed: ${(err as Error).message}`);
}

function createPlatformKeychainBackend(platform: NodeJS.Platform, run: KeychainCommandRunner = defaultKeychainRunner): KeychainBackend | undefined {
  if (platform === "darwin") {
    return {
      read(account) {
        try {
          const out = run("security", ["find-generic-password", "-a", account, "-s", KEYCHAIN_SERVICE, "-w"], { timeout: 5_000 });
          return decodeKeychainKey(out);
        } catch (err) {
          // `security` uses 44 for "item not found". Any other failure is a
          // read error, not absence — generating a new key here would orphan
          // ciphertext.
          if ((err as { status?: number | undefined }).status === 44) return undefined;
          throw keychainReadError(err);
        }
      },
      write(account, key) {
        try {
          run("security", ["add-generic-password", "-U", "-a", account, "-s", KEYCHAIN_SERVICE, "-w", key.toString("base64")], { timeout: 5_000 });
          return true;
        } catch {
          return false;
        }
      },
    };
  }
  if (platform === "linux") {
    return {
      read(account) {
        try {
          const out = run("secret-tool", ["lookup", "service", KEYCHAIN_SERVICE, "account", account], {
            timeout: 5_000,
          });
          return decodeKeychainKey(out);
        } catch (err) {
          if ((err as { status?: number | undefined }).status === 1) return undefined;
          throw keychainReadError(err);
        }
      },
      write(account, key) {
        try {
          run("secret-tool", ["store", "--label", KEYCHAIN_SERVICE, "service", KEYCHAIN_SERVICE, "account", account], {
            input: key.toString("base64"),
            timeout: 5_000,
          });
          return true;
        } catch {
          return false;
        }
      },
    };
  }
  if (platform === "win32") {
    const accountLiteral = (account: string) => account.replace(/'/g, "''");
    return {
      read(account) {
        const script =
          `$v = [Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]::new();` +
          `try { $c = $v.Retrieve('${KEYCHAIN_SERVICE}','${accountLiteral(account)}'); $c.RetrievePassword(); $c.Password } catch { '' }`;
        try {
          const out = run("powershell.exe", ["-NoProfile", "-Command", script], { timeout: 8_000 });
          return decodeKeychainKey(out);
        } catch (err) {
          throw keychainReadError(err);
        }
      },
      write(account, key) {
        const script =
          `$v = [Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]::new();` +
          `try { $v.Remove($v.Retrieve('${KEYCHAIN_SERVICE}','${accountLiteral(account)}')) } catch {};` +
          `$c = [Windows.Security.Credentials.PasswordCredential,Windows.Security.Credentials,ContentType=WindowsRuntime]::new('${KEYCHAIN_SERVICE}','${accountLiteral(account)}','${key.toString("base64")}');` +
          `$v.Add($c)`;
        try {
          run("powershell.exe", ["-NoProfile", "-Command", script], { timeout: 8_000 });
          return true;
        } catch {
          return false;
        }
      },
    };
  }
  return undefined;
}

export function _setKeychainBackendForTests(backend: KeychainBackend | undefined): void {
  keychainOverride = backend;
}

export function _createPlatformKeychainBackendForTests(platform: NodeJS.Platform, runner: KeychainCommandRunner): KeychainBackend | undefined {
  return createPlatformKeychainBackend(platform, runner);
}

export function isEncryptedSecret(value: string): boolean {
  return typeof value === "string" && /^cpenc:v[123]:/.test(value);
}

export function isEncryptedSecretLarge(value: string): boolean {
  return typeof value === "string" && (value.startsWith(SECRET_LARGE_PREFIX) || value.startsWith(LEGACY_LARGE_PREFIX));
}

function keychainDisabled(): boolean {
  return process.env.CODEPILOT_KEYCHAIN === "off" || process.env.VITEST !== undefined;
}

function keychainAccount(): string {
  return `master:${SECRETS_DIR()}`;
}

function activeKeychainBackend(): KeychainBackend | undefined {
  if (keychainOverride) return keychainOverride;
  if (keychainDisabled()) return undefined;
  return createPlatformKeychainBackend(process.platform);
}

function readKeychain(): Buffer | undefined {
  return activeKeychainBackend()?.read(keychainAccount());
}

function writeKeychain(key: Buffer): boolean {
  return activeKeychainBackend()?.write(keychainAccount(), key) ?? false;
}

async function readEnvelopeFile(): Promise<Buffer | undefined> {
  const path = MASTER_PATH();
  try {
    await access(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new SecretKeyError(`master key file is unreadable: ${(err as Error).message}`);
  }
  let raw: Buffer;
  try {
    raw = await readFile(path);
  } catch (err) {
    throw new SecretKeyError(`master key file is unreadable: ${(err as Error).message}`);
  }
  if (raw.length === 32) return raw;
  const hex = raw.toString("utf8").trim();
  if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, "hex");
  throw new SecretKeyError("master key file is corrupt");
}

function readEnvelopeFileSync(): Buffer | undefined {
  const path = MASTER_PATH();
  if (!existsSync(path)) return undefined;
  let raw: Buffer;
  try {
    raw = readFileSync(path);
  } catch (err) {
    throw new SecretKeyError(`master key file is unreadable: ${(err as Error).message}`);
  }
  if (raw.length === 32) return raw;
  const hex = raw.toString("utf8").trim();
  if (/^[0-9a-f]{64}$/i.test(hex)) return Buffer.from(hex, "hex");
  throw new SecretKeyError("master key file is corrupt");
}

async function persistMaster(key: Buffer): Promise<void> {
  if (writeKeychain(key)) {
    storageKind = "keychain";
    usedFileFallback = false;
    return;
  }
  await mkdir(SECRETS_DIR(), { recursive: true, mode: 0o700 });
  try {
    await chmod(SECRETS_DIR(), 0o700);
  } catch {
    /* best-effort */
  }
  await writeSensitiveFile(MASTER_PATH(), key);
  storageKind = "file";
  usedFileFallback = true;
}

function persistMasterSync(key: Buffer): void {
  if (writeKeychain(key)) {
    storageKind = "keychain";
    usedFileFallback = false;
    return;
  }
  writeSensitiveFileSync(MASTER_PATH(), key);
  storageKind = "file";
  usedFileFallback = true;
}

async function loadMasterUncached(create: boolean): Promise<Buffer> {
  let fromChain: Buffer | undefined;
  try {
    fromChain = readKeychain();
  } catch (err) {
    const file = await readEnvelopeFile();
    if (file) {
      cachedMaster = file;
      storageKind = "file";
      usedFileFallback = true;
      return file;
    }
    throw err;
  }
  if (fromChain) {
    cachedMaster = fromChain;
    storageKind = "keychain";
    usedFileFallback = false;
    return fromChain;
  }
  const fromFile = await readEnvelopeFile();
  if (fromFile) {
    cachedMaster = fromFile;
    storageKind = "file";
    usedFileFallback = !keychainDisabled();
    return fromFile;
  }
  if (!create) {
    throw new SecretKeyError("no master key is available to decrypt stored secrets");
  }
  const key = randomBytes(32);
  await persistMaster(key);
  cachedMaster = key;
  return key;
}

async function loadMaster(create: boolean): Promise<Buffer> {
  if (cachedMaster) return cachedMaster;
  // Concurrent first-use callers (e.g. parallel config loads) must share one
  // master key: otherwise each mints a key and the last write wins, orphaning
  // ciphertext encrypted with the other key.
  if (!pendingMasterLoad) {
    pendingMasterLoad = loadMasterUncached(create).finally(() => {
      pendingMasterLoad = undefined;
    });
  }
  return pendingMasterLoad;
}

function loadMasterSync(create: boolean): Buffer {
  if (cachedMaster) return cachedMaster;
  let fromChain: Buffer | undefined;
  try {
    fromChain = readKeychain();
  } catch (err) {
    const file = readEnvelopeFileSync();
    if (file) {
      cachedMaster = file;
      storageKind = "file";
      usedFileFallback = true;
      return file;
    }
    throw err;
  }
  if (fromChain) {
    cachedMaster = fromChain;
    storageKind = "keychain";
    usedFileFallback = false;
    return fromChain;
  }
  const fromFile = readEnvelopeFileSync();
  if (fromFile) {
    cachedMaster = fromFile;
    storageKind = "file";
    usedFileFallback = !keychainDisabled();
    return fromFile;
  }
  if (!create) {
    throw new SecretKeyError("no master key is available to decrypt stored secrets");
  }
  const key = randomBytes(32);
  persistMasterSync(key);
  cachedMaster = key;
  return key;
}

async function legacyPrivateKey(): Promise<string> {
  if (cachedLegacyPrivate) return cachedLegacyPrivate;
  try {
    await access(PRIVATE_PATH());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new SecretKeyError("legacy secret key is missing; re-enter the stored credentials");
    }
    throw new SecretKeyError(`legacy secret key is unreadable: ${(err as Error).message}`);
  }
  try {
    cachedLegacyPrivate = await readFile(PRIVATE_PATH(), "utf-8");
  } catch (err) {
    throw new SecretKeyError(`legacy secret key is unreadable: ${(err as Error).message}`);
  }
  return cachedLegacyPrivate;
}

function seal(plaintext: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return SECRET_PREFIX + [iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(":");
}

function open(blob: string, key: Buffer): string {
  const parts = blob.slice(SECRET_PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("malformed cpenc:v3 payload");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(parts[0]!, "base64"));
  decipher.setAuthTag(Buffer.from(parts[1]!, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(parts[2]!, "base64")), decipher.final()]).toString("utf8");
}

async function decryptLegacyV1(value: string): Promise<string> {
  const privateKey = await legacyPrivateKey();
  const buf = privateDecrypt(
    {
      key: privateKey,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    Buffer.from(value.slice(LEGACY_PREFIX.length), "base64"),
  );
  return buf.toString("utf8");
}

async function decryptLegacyV2(value: string): Promise<string> {
  const privateKey = await legacyPrivateKey();
  const parts = value.slice(LEGACY_LARGE_PREFIX.length).split(":");
  if (parts.length !== 4) throw new Error("malformed cpenc:v2 payload");
  const aesKey = privateDecrypt(
    {
      key: privateKey,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    Buffer.from(parts[0]!, "base64"),
  );
  const decipher = createDecipheriv("aes-256-gcm", aesKey, Buffer.from(parts[1]!, "base64"));
  decipher.setAuthTag(Buffer.from(parts[2]!, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(parts[3]!, "base64")), decipher.final()]).toString("utf8");
}

export async function encryptSecret(plaintext: string): Promise<string> {
  if (!plaintext || isEncryptedSecret(plaintext)) return plaintext;
  return seal(plaintext, await loadMaster(true));
}

export function encryptSecretSync(plaintext: string): string {
  if (!plaintext || isEncryptedSecret(plaintext)) return plaintext;
  return seal(plaintext, loadMasterSync(true));
}

export async function decryptSecret(value: string): Promise<string> {
  if (!value || !isEncryptedSecret(value)) return value;
  if (value.startsWith(SECRET_PREFIX)) return open(value, await loadMaster(false));
  if (value.startsWith(LEGACY_LARGE_PREFIX)) return decryptLegacyV2(value);
  if (value.startsWith(LEGACY_PREFIX)) return decryptLegacyV1(value);
  return value;
}

export function decryptSecretSync(value: string): string {
  if (!value || !isEncryptedSecret(value)) return value;
  if (value.startsWith(SECRET_PREFIX)) return open(value, loadMasterSync(false));
  throw new SecretKeyError("legacy ciphertext requires the async decrypt path");
}

export async function encryptSecretLarge(plaintext: string): Promise<string> {
  return encryptSecret(plaintext);
}

export async function decryptSecretLarge(value: string): Promise<string> {
  return decryptSecret(value);
}

const SECRET_FIELD_NAMES = new Set(["apiKey", "api_key", "token", "accessToken", "clientSecret"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function needsRewrite(value: string): boolean {
  return !value.startsWith(SECRET_PREFIX);
}

export async function encryptSecretFields(value: unknown): Promise<{ value: unknown; changed: boolean }> {
  let changed = false;
  const walk = async (node: unknown): Promise<unknown> => {
    if (Array.isArray(node)) {
      const out = [];
      for (const item of node) out.push(await walk(item));
      return out;
    }
    if (!isPlainObject(node)) return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (SECRET_FIELD_NAMES.has(k) && typeof v === "string" && v.length > 0) {
        if (!isEncryptedSecret(v) || needsRewrite(v)) {
          const plain = isEncryptedSecret(v) ? await decryptSecret(v) : v;
          out[k] = await encryptSecret(plain);
          changed = true;
        } else {
          out[k] = v;
        }
      } else if (isPlainObject(v) || Array.isArray(v)) {
        out[k] = await walk(v);
      } else {
        out[k] = v;
      }
    }
    return out;
  };
  const next = await walk(value);
  return { value: next, changed };
}

export async function decryptSecretFields(value: unknown): Promise<unknown> {
  const walk = async (node: unknown): Promise<unknown> => {
    if (Array.isArray(node)) {
      const out = [];
      for (const item of node) out.push(await walk(item));
      return out;
    }
    if (!isPlainObject(node)) return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (SECRET_FIELD_NAMES.has(k) && typeof v === "string" && v.length > 0) {
        if (isEncryptedSecret(v)) {
          try {
            out[k] = await decryptSecret(v);
          } catch (err) {
            throw new Error(`Failed to decrypt config field "${k}" — re-enter the API key in Settings${err instanceof Error ? ` (${err.message})` : ""}`);
          }
        } else {
          out[k] = v;
        }
      } else if (isPlainObject(v) || Array.isArray(v)) {
        out[k] = await walk(v);
      } else {
        out[k] = v;
      }
    }
    return out;
  };
  return walk(value);
}

export function secretStorageKind(): "keychain" | "file" | undefined {
  return storageKind;
}

export function secretStorageNoticeText(): string | undefined {
  if (!usedFileFallback) return undefined;
  return (
    "The OS keychain was unavailable, so CodePilot stored the secret-encryption master key in " +
    "~/.codepilot/secrets/master.key (mode 0600). Unlock or install a keychain to move the key off disk."
  );
}

export async function takeSecretStorageNotice(opts?: { home?: string | undefined }): Promise<string | undefined> {
  const text = secretStorageNoticeText();
  if (!text) return undefined;
  const marker = join(opts?.home ?? homeRoot(), ".codepilot", "notices", "secret-storage");
  try {
    await readFile(marker);
    return undefined;
  } catch {
    /* not shown yet */
  }
  try {
    await writeSensitiveFile(marker, `${new Date().toISOString()}\n`);
  } catch {
    return undefined;
  }
  return text;
}

export function _resetSecretCryptoCacheForTests(): void {
  cachedMaster = undefined;
  cachedLegacyPrivate = undefined;
  storageKind = undefined;
  usedFileFallback = false;
  keychainOverride = undefined;
}

export { PUBLIC_PATH as _publicPathForTests };

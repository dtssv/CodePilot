/** Chromium-family login-state import: read another browser's cookie store
 * and hand the plaintext cookies to the controlled browser. macOS-only —
 * Chromium encrypts cookie values with a key derived from the OS keychain,
 * and each platform's keychain machinery differs. Linux/Windows stay
 * unsupported until their keyring/dpapi paths are implemented and verified.
 *
 * The keychain read goes through the `security` CLI, which makes macOS itself
 * surface the consent prompt ("security wants to use your confidential
 * information") — the user authorizes the access interactively, the daemon
 * never holds keychain privileges it did not explicitly ask the user for. */
import { execFile } from "node:child_process";
import { createDecipheriv, pbkdf2Sync, createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ImportedCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix seconds; 0 when the cookie is a session cookie. */
  expires: number;
  secure: boolean;
  httpOnly: boolean;
}

export interface CookieImportSource {
  /** `chrome` for the default profile, `chrome:Profile 1` for additional
   * ones — the id is the import verb/RPC argument, so it must be stable. */
  id: string;
  name: string;
  /** Chromium user-data root containing per-profile Cookies databases. */
  root: string;
  /** Profile directory inside the root (`Default`, `Profile 1`, ...). */
  profile: string;
  /** macOS keychain service/account pair holding the Safe Storage secret. */
  keychainService: string;
  keychainAccount: string;
}

/** Chromium's epoch is microseconds since 1601-01-01; convert to unix secs. */
const CHROME_EPOCH_DELTA_SECONDS = 11644473600;

const CHROMIUM_SOURCES: Array<Omit<CookieImportSource, "root" | "profile"> & { rel: string }> = [
  { id: "chrome", name: "Google Chrome", rel: "Google/Chrome", keychainService: "Chrome Safe Storage", keychainAccount: "Chrome" },
  { id: "edge", name: "Microsoft Edge", rel: "Microsoft Edge", keychainService: "Microsoft Edge Safe Storage", keychainAccount: "Microsoft Edge" },
  { id: "brave", name: "Brave", rel: "BraveSoftware/Brave-Browser", keychainService: "Brave Safe Storage", keychainAccount: "Brave" },
  { id: "arc", name: "Arc", rel: "Arc/User Data", keychainService: "Arc Safe Storage", keychainAccount: "Arc" },
  { id: "chromium", name: "Chromium", rel: "Chromium", keychainService: "Chromium Safe Storage", keychainAccount: "Chromium" },
];

/** Sources whose user-data root exists on this machine, one entry per
 * profile — Chromium keeps a separate cookie store per profile directory
 * (`Default`, `Profile 1`, ...) and users often only live in a non-default
 * one. Directory listing is metadata, which macOS TCC still serves even
 * when file contents are protected — detection therefore works before the
 * user grants Full Disk Access, and the EPERM guidance surfaces at import
 * time instead of hiding sources. macOS-only surface. */
export function detectImportSources(home: string = homedir()): CookieImportSource[] {
  if (process.platform !== "darwin") return [];
  const out: CookieImportSource[] = [];
  for (const spec of CHROMIUM_SOURCES) {
    const root = join(home, "Library/Application Support", spec.rel);
    if (!existsSync(root)) continue;
    let profileDirs: string[] = [];
    try {
      profileDirs = readdirSync(root).filter((entry) => entry === "Default" || /^Profile \d+$/.test(entry));
    } catch {
      profileDirs = [];
    }
    if (profileDirs.length === 0) profileDirs = ["Default"];
    for (const profile of profileDirs.sort()) {
      out.push({
        id: profile === "Default" ? spec.id : `${spec.id}:${profile}`,
        name: profile === "Default" ? spec.name : `${spec.name} (${profile})`,
        root,
        profile,
        keychainService: spec.keychainService,
        keychainAccount: spec.keychainAccount,
      });
    }
  }
  return out;
}

/** Chromium derives the cookie cipher key from the Safe Storage secret with
 * PBKDF2-SHA1, salt "saltysalt", 1003 iterations, 16 bytes — constant across
 * every Chromium-family browser on macOS, only the secret differs. */
export function deriveCookieKey(safeStorageSecret: string): Buffer {
  return pbkdf2Sync(safeStorageSecret, "saltysalt", 1003, 16, "sha1");
}

/** Decrypt one v10-prefixed cookie blob. Chromium on macOS is AES-128-CBC
 * with an IV of sixteen space bytes. Since M130 the plaintext is prefixed
 * with SHA256(host_key) so tampered databases fail integrity checks — verify
 * and strip that prefix when present rather than guessing at padding. */
export function decryptCookieValue(key: Buffer, blob: Buffer, hostKey: string): string | null {
  if (blob.length < 3 + 16 || blob.subarray(0, 3).toString("utf8") !== "v10") return null;
  const ciphertext = blob.subarray(3);
  if (ciphertext.length % 16 !== 0) return null;
  const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  decipher.setAutoPadding(false);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const padLen = plain[plain.length - 1];
  if (padLen === undefined || padLen < 1 || padLen > 16 || padLen > plain.length) return null;
  let body = plain.subarray(0, plain.length - padLen);
  if (body.length >= 32) {
    const hostHash = createHash("sha256").update(hostKey).digest();
    if (body.subarray(0, 32).equals(hostHash)) body = body.subarray(32);
  }
  return body.toString("utf8");
}

interface CookieRow {
  host_key: string;
  name: string;
  path: string;
  expires_utc: number;
  is_secure: number;
  is_httponly: number;
  ev: string;
}

async function readSafeStorageSecret(source: CookieImportSource): Promise<string> {
  const { stdout } = await execFileAsync(
    "security",
    ["find-generic-password", "-s", source.keychainService, "-a", source.keychainAccount, "-w"],
    { timeout: 60_000 },
  );
  const secret = stdout.trim();
  if (!secret) throw new Error(`keychain entry for ${source.name} is empty`);
  return secret;
}

/** Copy the live sqlite triple aside before reading — the owning browser
 * holds a lock on the real files, and reading in place both risks corruption
 * of reads and can disturb the owner's writes. */
function stageCookieDb(dbPath: string): { staged: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "codepilot-cookie-import-"));
  const staged = join(dir, "Cookies");
  try {
    copyFileSync(dbPath, staged);
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    // macOS protects browser profile data behind TCC — EPERM here means the
    // host process lacks Full Disk Access, and no API exists to request it
    // programmatically; the user must grant it once in System Settings.
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "EPERM") {
      throw new Error(
        "macOS is blocking access to the browser profile — grant Full Disk Access to this app in System Settings → Privacy & Security → Full Disk Access, then retry",
      );
    }
    throw err;
  }
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(dbPath + suffix)) copyFileSync(dbPath + suffix, staged + suffix);
  }
  return { staged, dir };
}

/** Import the decrypted cookies of one source's default profile. Profiles
 * beyond Default are out of scope — multi-profile selection needs a picker
 * UX that does not exist yet. */
export async function importCookiesFromSource(
  source: CookieImportSource,
  opts: { sqliteBin?: string } = {},
): Promise<ImportedCookie[]> {
  const sqliteBin = opts.sqliteBin ?? "/usr/bin/sqlite3";
  const profiles = [source.profile];
  const key = deriveCookieKey(await readSafeStorageSecret(source));
  const out: ImportedCookie[] = [];
  for (const profile of profiles) {
    const dbPath = join(source.root, profile, "Cookies");
    if (!existsSync(dbPath)) continue;
    const { staged, dir } = stageCookieDb(dbPath);
    try {
      const { stdout } = await execFileAsync(sqliteBin, [
        "-json", staged,
        "SELECT host_key, name, path, expires_utc, is_secure, is_httponly, hex(encrypted_value) ev FROM cookies",
      ], { timeout: 60_000, maxBuffer: 256 * 1024 * 1024 });
      const rows = JSON.parse(stdout.trim() || "[]") as CookieRow[];
      for (const row of rows) {
        const blob = Buffer.from(row.ev, "hex");
        const value = decryptCookieValue(key, blob, row.host_key);
        if (value === null || value.length === 0) continue;
        out.push({
          name: row.name,
          value,
          domain: row.host_key,
          path: row.path || "/",
          expires: row.expires_utc > 0
            ? Math.max(0, Math.floor(row.expires_utc / 1_000_000) - CHROME_EPOCH_DELTA_SECONDS)
            : 0,
          secure: row.is_secure === 1,
          httpOnly: row.is_httponly === 1,
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Cookie jar: imported login state persists at rest so every later browser
// session can be seeded, not just the one the import ran in. The jar is
// encrypted with the same machine-bound secret machinery as config apiKeys —
// plaintext cookies are bearer tokens and never touch disk unencrypted.

import { encryptSecretLarge, decryptSecretLarge, isEncryptedSecretLarge } from "@codepilot/trust/secretCrypto.js";

interface CookieJarDoc {
  version: 1;
  importedAt: string;
  source: string;
  cookies: ImportedCookie[];
}

function jarFilePath(home: string = homedir()): string {
  return join(home, ".codepilot", "browser-cookies.json");
}

/** Persist imported cookies into the encrypted jar, replacing the jar's
 * previous contents for that source — a re-import is a refresh, and cookies
 * the source no longer holds should not linger as stale bearer tokens. */
export async function persistCookiesToJar(
  sourceId: string,
  cookies: ImportedCookie[],
  home: string = homedir(),
): Promise<string> {
  // Merge over other sources' entries: read what the jar already holds,
  // drop rows from this source, append the fresh set.
  const existing = await readCookieJar(home).catch(() => [] as ImportedCookie[]);
  const keep = existing.filter((c) => (c as ImportedCookie & { __source?: string }).__source !== sourceId);
  const tagged = cookies.map((c) => ({ ...c, __source: sourceId }));
  const doc: CookieJarDoc = {
    version: 1,
    importedAt: new Date().toISOString(),
    source: sourceId,
    cookies: [...keep, ...tagged] as ImportedCookie[],
  };
  const encrypted = await encryptSecretLarge(JSON.stringify(doc));
  const path = jarFilePath(home);
  mkdirSync(join(home, ".codepilot"), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify({ enc: encrypted }) + "\n", { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best-effort */
  }
  return path;
}

/** Read and decrypt the jar. Absent or undecryptable jars degrade to an
 * empty jar — seeding is a bonus, never a reason to fail a browser launch. */
export async function readCookieJar(home: string = homedir()): Promise<ImportedCookie[]> {
  const path = jarFilePath(home);
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf-8")) as { enc?: string };
  if (!parsed.enc || !isEncryptedSecretLarge(parsed.enc)) return [];
  const doc = JSON.parse(await decryptSecretLarge(parsed.enc)) as CookieJarDoc;
  return Array.isArray(doc.cookies) ? doc.cookies : [];
}

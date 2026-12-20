/** Browser login-state persistence and import composition.
 *
 * The browser package owns Chromium profile discovery/decryption primitives;
 * this module owns the bearer-token jar because secret-at-rest storage belongs
 * in core's trust composition. Keeping the encrypted jar here preserves the
 * browser package as a leaf with no dependency on the trust package. */
import { homedir } from "node:os";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  detectImportSources,
  importCookiesFromSource,
  type ImportedCookie,
} from "@codepilot/browser/cookieImport.js";
import {
  decryptSecretLarge,
  encryptSecretLarge,
  isEncryptedSecretLarge,
} from "@codepilot/trust/secretCrypto.js";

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

/** Detected browser profiles the user can pull sign-in state from. Only ids
 * and display names cross the wire — paths and keychain specifics stay
 * server-side. */
export function listBrowserImportSources(): Array<{ id: string; name: string }> {
  return detectImportSources().map(({ id, name }) => ({ id, name }));
}

/** Import cookies from one detected source into the encrypted jar. Live
 * browser sessions pick the jar up the next time a backend launches; the
 * session that triggered the import can close and reopen its browser to
 * inherit immediately. */
export async function importBrowserLoginState(
  sourceId: string,
): Promise<{ imported: number; source: string }> {
  const source = detectImportSources().find((s) => s.id === sourceId);
  if (!source) {
    throw new Error(
      `unknown import source "${sourceId}" — run browser/listImportSources for the current set`,
    );
  }
  const cookies = await importCookiesFromSource(source);
  await persistCookiesToJar(source.id, cookies);
  return { imported: cookies.length, source: source.name };
}

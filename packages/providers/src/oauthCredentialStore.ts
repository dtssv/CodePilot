/**
 * Installation-scoped persistence mechanics shared by the per-vendor OAuth
 * credential stores: a JSON document in the user config home, written
 * owner-only, validated on read. Vendor modules parameterize the file name
 * and any validation beyond the universal token triple — the mechanics of
 * where and how must not drift across vendors.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { writeSensitiveFileSync } from "@codepilot/platform/sensitiveWrite.js";
import { decryptSecretSync, encryptSecretSync, isEncryptedSecret } from "@codepilot/trust/secretCrypto.js";

export interface OAuthCredentialStore<T> {
  save(credential: T): void;
  load(): T | undefined;
  /** Sign-out is a truthful no-op when nothing was stored. */
  clear(): Promise<boolean>;
}

export function configHome(): string {
  return process.env.CODEPILOT_CONFIG_HOME ?? join(homedir(), ".codepilot");
}

export function oauthCredentialStore<T extends { access: string; refresh: string; expiresAt: number }>(
  filename: string,
  extraValid?: (c: Partial<T>) => boolean,
): OAuthCredentialStore<T> {
  const path = (): string => join(configHome(), filename);
  return {
    save(credential) {
      mkdirSync(configHome(), { recursive: true });
      writeSensitiveFileSync(path(), `${JSON.stringify({ enc: encryptSecretSync(JSON.stringify(credential)) })}\n`);
    },
    load() {
      try {
        const raw: unknown = JSON.parse(readFileSync(path(), "utf8"));
        if (typeof raw !== "object" || raw === null) return undefined;
        const wrapped = raw as { enc?: unknown | undefined };
        const parsed = typeof wrapped.enc === "string" && isEncryptedSecret(wrapped.enc) ? (JSON.parse(decryptSecretSync(wrapped.enc)) as unknown) : raw;
        if (typeof parsed !== "object" || parsed === null) return undefined;
        const c = parsed as Partial<T>;
        if (typeof c.access !== "string" || typeof c.refresh !== "string" || typeof c.expiresAt !== "number") {
          return undefined;
        }
        if (extraValid && !extraValid(c)) return undefined;
        if (!(typeof wrapped.enc === "string" && isEncryptedSecret(wrapped.enc))) {
          writeSensitiveFileSync(path(), `${JSON.stringify({ enc: encryptSecretSync(JSON.stringify(c)) })}\n`);
        }
        return c as T;
      } catch {
        return undefined;
      }
    },
    async clear() {
      const existed = existsSync(path());
      if (existed) {
        await unlink(path()).catch(() => undefined);
      }
      return existed;
    },
  };
}

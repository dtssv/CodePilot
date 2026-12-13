/**
 * Installation-scoped persistence mechanics shared by the per-vendor OAuth
 * credential stores: a JSON document in the user config home, written
 * owner-only, validated on read. Vendor modules parameterize the file name
 * and any validation beyond the universal token triple — the mechanics of
 * where and how must not drift across vendors.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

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
      writeFileSync(path(), `${JSON.stringify(credential, null, 2)}\n`, { mode: 0o600 });
    },
    load() {
      try {
        const raw: unknown = JSON.parse(readFileSync(path(), "utf8"));
        if (typeof raw !== "object" || raw === null) return undefined;
        const c = raw as Partial<T>;
        if (typeof c.access !== "string" || typeof c.refresh !== "string" || typeof c.expiresAt !== "number") {
          return undefined;
        }
        if (extraValid && !extraValid(c)) return undefined;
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

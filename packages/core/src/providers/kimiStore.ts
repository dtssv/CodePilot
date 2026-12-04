/**
 * Installation-scoped persistence for the Kimi OAuth credential, alongside
 * the other subscription bundles in the user config home.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { KimiCredential } from "./kimiAuth.js";

function credentialPath(): string {
  return join(process.env.CODEPILOT_CONFIG_HOME ?? join(homedir(), ".codepilot"), "kimi-oauth.json");
}

export function saveKimiCredential(credential: KimiCredential): void {
  const dir = process.env.CODEPILOT_CONFIG_HOME ?? join(homedir(), ".codepilot");
  mkdirSync(dir, { recursive: true });
  writeFileSync(credentialPath(), `${JSON.stringify(credential, null, 2)}\n`, { mode: 0o600 });
}

export function loadKimiCredential(): KimiCredential | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(credentialPath(), "utf8"));
    if (typeof raw !== "object" || raw === null) return undefined;
    const c = raw as Partial<KimiCredential>;
    if (typeof c.access !== "string" || typeof c.refresh !== "string" || typeof c.expiresAt !== "number") {
      return undefined;
    }
    return c as KimiCredential;
  } catch {
    return undefined;
  }
}

/** Sign-out is a truthful no-op when nothing was stored. */
export async function clearKimiCredential(): Promise<boolean> {
  const existed = existsSync(credentialPath());
  if (existed) {
    await unlink(credentialPath()).catch(() => undefined);
  }
  return existed;
}

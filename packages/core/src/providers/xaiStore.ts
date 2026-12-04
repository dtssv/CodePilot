/**
 * Installation-scoped persistence for the xAI OAuth credential, alongside
 * the other subscription bundles in the user config home.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { XaiCredential } from "./xaiAuth.js";

function configHome(): string {
  return process.env.CODEPILOT_CONFIG_HOME ?? join(homedir(), ".codepilot");
}

function credentialPath(): string {
  return join(configHome(), "xai-oauth.json");
}

export function saveXaiCredential(credential: XaiCredential): void {
  mkdirSync(configHome(), { recursive: true });
  writeFileSync(credentialPath(), `${JSON.stringify(credential, null, 2)}\n`, { mode: 0o600 });
}

export function loadXaiCredential(): XaiCredential | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(credentialPath(), "utf8"));
    if (typeof raw !== "object" || raw === null) return undefined;
    const c = raw as Partial<XaiCredential>;
    if (typeof c.access !== "string" || typeof c.refresh !== "string" || typeof c.expiresAt !== "number") {
      return undefined;
    }
    return c as XaiCredential;
  } catch {
    return undefined;
  }
}

/** Sign-out is a truthful no-op when nothing was stored. */
export async function clearXaiCredential(): Promise<boolean> {
  const existed = existsSync(credentialPath());
  if (existed) {
    await unlink(credentialPath()).catch(() => undefined);
  }
  return existed;
}

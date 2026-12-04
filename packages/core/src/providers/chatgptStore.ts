/**
 * Installation-scoped persistence for ChatGPT OAuth credentials and the
 * stable device ID OpenAI uses to identify this installation. Both live in
 * the user config home — they are neither project data nor session data.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChatGptCredential } from "./chatgptAuth.js";

function configHome(): string {
  return process.env.CODEPILOT_CONFIG_HOME ?? join(homedir(), ".codepilot");
}

function deviceIdPath(): string {
  return join(configHome(), "device-id");
}

function credentialPath(): string {
  return join(configHome(), "chatgpt-oauth.json");
}

/** Stable installation UUID, generated once and reused — OpenAI binds the
 * issued client to it, so rotating it would strand existing credentials. */
export function loadOrCreateDeviceId(): string {
  const path = deviceIdPath();
  try {
    const existing = readFileSync(path, "utf8").trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(existing)) {
      return existing.toLowerCase();
    }
  } catch {
    // Missing or unreadable — regenerate below.
  }
  const id = randomUUID();
  mkdirSync(configHome(), { recursive: true });
  writeFileSync(path, `${id}\n`, { mode: 0o600 });
  return id;
}

export function saveChatGptCredential(credential: ChatGptCredential): void {
  mkdirSync(configHome(), { recursive: true });
  writeFileSync(credentialPath(), `${JSON.stringify(credential, null, 2)}\n`, { mode: 0o600 });
}

export function loadChatGptCredential(): ChatGptCredential | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(credentialPath(), "utf8"));
    if (typeof raw !== "object" || raw === null) return undefined;
    const c = raw as Partial<ChatGptCredential>;
    if (
      typeof c.access !== "string" || typeof c.refresh !== "string" ||
      typeof c.expiresAt !== "number" || typeof c.clientId !== "string" ||
      !Array.isArray(c.scopes)
    ) {
      return undefined;
    }
    return c as ChatGptCredential;
  } catch {
    return undefined;
  }
}

/** Sign-out is a truthful no-op when nothing was stored. */
export async function clearChatGptCredential(): Promise<boolean> {
  const existed = existsSync(credentialPath());
  if (existed) {
    await unlink(credentialPath()).catch(() => undefined);
  }
  return existed;
}

export function chatgptCredentialExists(): boolean {
  return existsSync(credentialPath());
}

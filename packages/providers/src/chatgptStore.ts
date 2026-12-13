/**
 * Installation-scoped persistence for ChatGPT OAuth credentials and the
 * stable device ID OpenAI uses to identify this installation. Both live in
 * the user config home — they are neither project data nor session data.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ChatGptCredential } from "./chatgptAuth.js";
import { oauthCredentialStore } from "./oauthCredentialStore.js";

function configHome(): string {
  return process.env.CODEPILOT_CONFIG_HOME ?? join(homedir(), ".codepilot");
}

function deviceIdPath(): string {
  return join(configHome(), "device-id");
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

const store = oauthCredentialStore<ChatGptCredential>(
  "chatgpt-oauth.json",
  (c) => typeof c.clientId === "string" && Array.isArray(c.scopes),
);

export function saveChatGptCredential(credential: ChatGptCredential): void {
  store.save(credential);
}

export function loadChatGptCredential(): ChatGptCredential | undefined {
  return store.load();
}

/** Sign-out is a truthful no-op when nothing was stored. */
export function clearChatGptCredential(): Promise<boolean> {
  return store.clear();
}

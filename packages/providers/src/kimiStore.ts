/**
 * Installation-scoped persistence for the Kimi OAuth credential, alongside
 * the other subscription bundles in the user config home.
 */

import type { KimiCredential } from "./kimiAuth.js";
import { oauthCredentialStore } from "./oauthCredentialStore.js";

const store = oauthCredentialStore<KimiCredential>("kimi-oauth.json");

export function saveKimiCredential(credential: KimiCredential): void {
  store.save(credential);
}

export function loadKimiCredential(): KimiCredential | undefined {
  return store.load();
}

/** Sign-out is a truthful no-op when nothing was stored. */
export function clearKimiCredential(): Promise<boolean> {
  return store.clear();
}

/**
 * Installation-scoped persistence for the xAI OAuth credential, alongside
 * the other subscription bundles in the user config home.
 */

import type { XaiCredential } from "./xaiAuth.js";
import { oauthCredentialStore } from "./oauthCredentialStore.js";

const store = oauthCredentialStore<XaiCredential>("xai-oauth.json");

export function saveXaiCredential(credential: XaiCredential): void {
  store.save(credential);
}

export function loadXaiCredential(): XaiCredential | undefined {
  return store.load();
}

/** Sign-out is a truthful no-op when nothing was stored. */
export function clearXaiCredential(): Promise<boolean> {
  return store.clear();
}

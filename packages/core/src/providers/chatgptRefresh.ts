/**
 * Config-boundary token freshness: when the active config carries an OpenAI
 * preset backed by a stored ChatGPT OAuth bundle, refresh expiring access
 * tokens at load time so every downstream consumer (sessions, aux models)
 * transparently sees a usable key. Fail-soft by design — a network hiccup
 * must never make configuration unloadable; the previous token stands.
 */

import type { CodepilotConfig } from "../types.js";
import { isChatGptCredentialExpiring, refreshChatGptCredential } from "./chatgptAuth.js";
import { loadChatGptCredential, saveChatGptCredential } from "./chatgptStore.js";
import { refreshKimiCredential, isKimiCredentialExpiring } from "./kimiAuth.js";
import { loadKimiCredential, saveKimiCredential } from "./kimiStore.js";
import { refreshXaiCredential, isXaiCredentialExpiring } from "./xaiAuth.js";
import { loadXaiCredential, saveXaiCredential } from "./xaiStore.js";

interface ProvidersShape {
  providers?: Record<string, { apiKey?: string }>;
}

/** Refresh the stored bundle when expiring and return the config with the
 * openai preset's apiKey aligned to the fresh access token. Returns the
 * input unchanged (same reference) when nothing applies. */
export async function refreshChatGptIfExpiring<T extends CodepilotConfig>(config: T): Promise<T> {
  let out = await refreshOne(config, "openai", loadChatGptCredential, isChatGptCredentialExpiring, refreshChatGptCredential, saveChatGptCredential);
  out = await refreshOne(out, "kimi", loadKimiCredential, isKimiCredentialExpiring, refreshKimiCredential, saveKimiCredential);
  out = await refreshOne(out, "xai", loadXaiCredential, isXaiCredentialExpiring, refreshXaiCredential, saveXaiCredential);
  return out;
}

interface Bundle {
  access: string;
  expiresAt: number;
}

/** One subscription family: refresh the stored bundle when expiring and
 * align the preset's in-memory apiKey to the fresh access token. */
async function refreshOne<T extends CodepilotConfig, B extends Bundle>(
  config: T,
  presetId: string,
  load: () => B | undefined,
  isExpiring: (b: B) => boolean,
  refresh: (b: B) => Promise<B>,
  save: (b: B) => void,
): Promise<T> {
  const shape = config as ProvidersShape;
  const preset = shape.providers?.[presetId];
  if (!preset) return config;
  const bundle = load();
  if (!bundle || !isExpiring(bundle)) return config;
  try {
    const fresh = await refresh(bundle);
    save(fresh);
    // The bundle is the source of truth; align the in-memory preset so this
    // boot's provider construction picks up the fresh access token. The
    // on-disk preset key is intentionally left stale — it is only a
    // bootstrap for flows that bypass the bundle.
    return {
      ...config,
      providers: {
        ...shape.providers,
        [presetId]: { ...preset, apiKey: fresh.access },
      },
    } as T;
  } catch {
    return config;
  }
}

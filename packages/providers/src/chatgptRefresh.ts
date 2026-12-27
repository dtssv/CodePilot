/**
 * Config-boundary token freshness: when the active config carries an OpenAI
 * preset backed by a stored ChatGPT OAuth bundle, refresh expiring access
 * tokens at load time so every downstream consumer (sessions, aux models)
 * transparently sees a usable key. Fail-soft by design — a network hiccup
 * must never make configuration unloadable; the previous token stands.
 */

import { isChatGptCredentialExpiring, refreshChatGptCredential } from "./chatgptAuth.js";
import { loadChatGptCredential, saveChatGptCredential } from "./chatgptStore.js";
import { refreshKimiCredential, isKimiCredentialExpiring } from "./kimiAuth.js";
import { loadKimiCredential, saveKimiCredential } from "./kimiStore.js";
import { refreshXaiCredential, isXaiCredentialExpiring } from "./xaiAuth.js";
import { loadXaiCredential, saveXaiCredential } from "./xaiStore.js";

interface ProvidersShape {
  providers?: Record<string, { apiKey?: string | undefined }> | undefined;
}

interface SubscriptionFamily<B extends Bundle = Bundle> {
  load(): B | undefined;
  // Method signatures (not function-typed properties): the concrete family
  // credentials differ in their extra fields, and method bivariance keeps the
  // heterogeneous table assignable without casts.
  isExpiring(b: B): boolean;
  refresh(b: B): Promise<B>;
  save(b: B): void;
}

/** The subscription families keyed by their preset id: the bundle on disk is
 * the source of truth, the preset key only a bootstrap. */
const SUBSCRIPTION_FAMILIES: Record<string, SubscriptionFamily> = {
  openai: {
    load: loadChatGptCredential,
    isExpiring: isChatGptCredentialExpiring,
    refresh: refreshChatGptCredential,
    save: saveChatGptCredential,
  },
  kimi: {
    load: loadKimiCredential,
    isExpiring: isKimiCredentialExpiring,
    refresh: refreshKimiCredential,
    save: saveKimiCredential,
  },
  xai: {
    load: loadXaiCredential,
    isExpiring: isXaiCredentialExpiring,
    refresh: refreshXaiCredential,
    save: saveXaiCredential,
  },
};

/** Preset ids that are subscription-backed — construction wiring keys on this
 * to decide whether request-time resolution applies. */
export function subscriptionFamilyFor(presetId: string | undefined): SubscriptionFamily | undefined {
  return presetId ? SUBSCRIPTION_FAMILIES[presetId] : undefined;
}

/** Single-flight refresh per family: concurrent stream calls (parallel
 * turns, subagents) must not trigger parallel refreshes — refresh-token
 * rotation makes the loser of that race permanently invalid. Keyed by the
 * family object itself: families are singletons, and identity keying cannot
 * collide the way a registry-name lookup can. */
const inflightRefresh = new WeakMap<object, Promise<string | undefined>>();

/** Request-time access-token resolution for a subscription family: load the
 * bundle, refresh when expiring (single-flighted), return the usable token —
 * or undefined when nothing is stored, so the caller falls back to its
 * static key. Fail-soft like the load-time path: a refresh hiccup yields the
 * previous token rather than failing the call. */
export function subscriptionTokenResolver(family: SubscriptionFamily): () => Promise<string | undefined> {
  return async () => {
    const bundle = family.load();
    if (!bundle) return undefined;
    if (!family.isExpiring(bundle)) return bundle.access;
    const existing = inflightRefresh.get(family);
    if (existing) return existing;
    const flight = (async (): Promise<string | undefined> => {
      try {
        const fresh = await family.refresh(bundle);
        family.save(fresh);
        return fresh.access;
      } catch {
        return bundle.access;
      } finally {
        inflightRefresh.delete(family);
      }
    })();
    inflightRefresh.set(family, flight);
    return flight;
  };
}

/** Refresh the stored bundle when expiring and return the config with the
 * openai preset's apiKey aligned to the fresh access token. Returns the
 * input unchanged (same reference) when nothing applies. */
export async function refreshChatGptIfExpiring<T extends ProvidersShape>(config: T): Promise<T> {
  let out = config;
  for (const [presetId, family] of Object.entries(SUBSCRIPTION_FAMILIES)) {
    out = await refreshOne(out, presetId, family.load, family.isExpiring, family.refresh, family.save);
  }
  return out;
}

interface Bundle {
  access: string;
  expiresAt: number;
}

/** One subscription family: refresh the stored bundle when expiring and
 * align the preset's in-memory apiKey to the fresh access token. */
async function refreshOne<T extends ProvidersShape, B extends Bundle>(
  config: T,
  presetId: string,
  load: () => B | undefined,
  isExpiring: (b: B) => boolean,
  refresh: (b: B) => Promise<B>,
  save: (b: B) => void,
): Promise<T> {
  const preset = config.providers?.[presetId];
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
        ...config.providers,
        [presetId]: { ...preset, apiKey: fresh.access },
      },
    } as T;
  } catch {
    return config;
  }
}

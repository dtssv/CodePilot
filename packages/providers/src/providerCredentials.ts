// Provider credential lifecycle: persist a minted credential into the user
// config without disturbing the rest of the preset, and strip it back out on
// sign-out. Shared by the daemon's device-flow handler and in-process
// sign-in paths.

import type { ProviderPreset, ProvidersConfig } from "./schemaModels.js";
import {
  PROVIDER_TEMPLATES,
  readUserConfigFile,
  templateToPreset,
  upsertUserProvider,
  writeUserConfigFile,
} from "./providerCatalog.js";

/** Persist a minted credential as the provider preset's apiKey, falling back
 * to the catalog template when no preset exists yet — every other field of
 * an existing preset (model choice, capabilities) survives. Shared by the
 * daemon's device-flow handler and in-process sign-in paths. */
export async function persistProviderApiKey(
  id: string,
  apiKey: string,
): Promise<void> {
  let preset: ProviderPreset | undefined;
  try {
    const { raw } = await readUserConfigFile();
    preset = (raw.providers as ProvidersConfig | undefined)?.[id];
  } catch {
    /* fall through to the catalog template */
  }
  if (!preset) {
    const tmpl = PROVIDER_TEMPLATES.find((t) => t.id === id);
    if (!tmpl) throw new Error(`provider template "${id}" is missing`);
    preset = templateToPreset(tmpl);
  }
  await upsertUserProvider(id, { ...preset, apiKey });
}

/** Remove a provider's stored credential while keeping the rest of its
 * preset (model choices, capabilities) intact — signing out of a provider
 * that was never credentialed is a truthful no-op. Returns whether a
 * credential existed. */
export async function clearProviderCredential(id: string): Promise<boolean> {
  const { raw } = await readUserConfigFile();
  const providers = (raw.providers as ProvidersConfig | undefined) ?? {};
  const preset = providers[id];
  if (!preset || typeof preset.apiKey !== "string" || preset.apiKey.length === 0) return false;
  const next = { ...preset } as Record<string, unknown>;
  delete next.apiKey;
  raw.providers = { ...providers, [id]: next as ProviderPreset };
  await writeUserConfigFile(raw);
  return true;
}


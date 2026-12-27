import { loadConfig as coreLoadConfig, loadConfigWithSources, type CodepilotConfig } from "@codepilot/core";

export async function loadConfigSafe(
  cwd: string,
  opts?: {
    profile?: string | undefined;
    patch?: Record<string, unknown> | undefined;
  },
): Promise<CodepilotConfig | undefined> {
  try {
    if (opts?.profile || opts?.patch) {
      return (
        await loadConfigWithSources(cwd, undefined, {
          ...(opts.profile !== undefined ? { profile: opts.profile } : {}),
          ...(opts.patch !== undefined ? { patch: opts.patch } : {}),
        })
      ).config;
    }
    return await coreLoadConfig(cwd);
  } catch {
    return undefined;
  }
}

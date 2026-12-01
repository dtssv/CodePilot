import {
  listProviderTemplates,
  loadConfigWithSources,
  templateToPreset,
  upsertUserProvider,
  type ProviderPreset,
} from "@codepilot/core";
import { RpcError, ErrorCode } from "../../rpc.js";
import { assertInitialized, type ServerContext } from "../context.js";
import {
  cancelCopilotAuth,
  getCopilotAuthSnapshot,
  startCopilotAuth,
  type CopilotAuthSnapshot,
} from "../copilotOauth.js";

const COPILOT_ID = "copilot";

/**
 * Persist the minted GitHub token as the `copilot` preset's apiKey — that field
 * is what `CopilotProvider` reads as `githubToken`. Keeps every other field of
 * an existing preset (model choice, capabilities) intact.
 */
async function persistCopilotToken(
  ctx: ServerContext,
  accessToken: string,
  providerId = COPILOT_ID,
): Promise<void> {
  let preset: ProviderPreset | undefined;
  try {
    const loaded = await loadConfigWithSources(ctx.defaultCwd);
    preset = loaded.config.providers?.[providerId];
  } catch {
    /* fall through to the catalog template */
  }
  if (!preset) {
    const tmpl = (await listProviderTemplates()).find((t) => t.id === COPILOT_ID);
    if (!tmpl) {
      throw new RpcError(ErrorCode.InternalError, "copilot provider template is missing");
    }
    preset = templateToPreset(tmpl);
  }
  await upsertUserProvider(providerId, { ...preset, apiKey: accessToken });
}

/** Begin the GitHub device flow; resolves once the user code is available. */
export async function handleCopilotAuthStart(
  ctx: ServerContext,
  params: { clientId?: string; providerId?: string } = {},
): Promise<CopilotAuthSnapshot> {
  assertInitialized(ctx);
  const providerId = params?.providerId?.trim() || COPILOT_ID;
  return startCopilotAuth({
    ...(params?.clientId ? { clientId: params.clientId } : {}),
    onToken: (token) => persistCopilotToken(ctx, token, providerId),
  });
}

/** Poll the flow state while the settings UI shows the user code. */
export function handleCopilotAuthStatus(ctx: ServerContext): CopilotAuthSnapshot {
  assertInitialized(ctx);
  return getCopilotAuthSnapshot();
}

/** Abort a pending authorization (user closed the dialog). */
export function handleCopilotAuthCancel(ctx: ServerContext): CopilotAuthSnapshot {
  assertInitialized(ctx);
  return cancelCopilotAuth();
}

import {
  clearProviderCredential,
  listProviderTemplates,
  readUserConfigFile,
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
import {
  cancelDeviceAuth,
  getDeviceAuthSnapshot,
  isDeviceFlowProvider,
  startDeviceAuth,
  type DeviceAuthSnapshot,
} from "../deviceOauth.js";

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
    const { raw } = await readUserConfigFile();
    preset = (raw.providers as Record<string, ProviderPreset> | undefined)?.[providerId];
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

/** Begin the generic device flow for one provider (kimi/xai). The access
 * token persists as the preset apiKey through the same template-fallback
 * path as Copilot; the OAuth bundle save is the flow host's own step. */
export async function handleDeviceAuthStart(
  ctx: ServerContext,
  params: { providerId?: string } = {},
): Promise<DeviceAuthSnapshot> {
  assertInitialized(ctx);
  const providerId = params?.providerId?.trim() ?? "";
  if (!isDeviceFlowProvider(providerId)) {
    throw new RpcError(ErrorCode.InvalidParams, `provider "${providerId}" has no device-flow sign-in`);
  }
  return startDeviceAuth({
    providerId,
    onToken: (id, token) => persistCopilotToken(ctx, token, id),
  });
}

/** Poll one provider's device-flow state. */
export function handleDeviceAuthStatus(
  ctx: ServerContext,
  params: { providerId?: string } = {},
): DeviceAuthSnapshot {
  assertInitialized(ctx);
  return getDeviceAuthSnapshot(params?.providerId?.trim() ?? "");
}

/** Abort one provider's pending flow. */
export function handleDeviceAuthCancel(
  ctx: ServerContext,
  params: { providerId?: string } = {},
): DeviceAuthSnapshot {
  assertInitialized(ctx);
  return cancelDeviceAuth(params?.providerId?.trim() ?? "");
}

/** Remove the provider's stored credential server-side — sign-out needs no
 * user interaction, so remote sessions round-trip it fully. */
export async function handleProviderLogout(
  ctx: ServerContext,
  params: { providerId?: string } = {},
): Promise<{ removed: boolean }> {
  assertInitialized(ctx);
  const providerId = params?.providerId?.trim() || COPILOT_ID;
  return { removed: await clearProviderCredential(providerId) };
}

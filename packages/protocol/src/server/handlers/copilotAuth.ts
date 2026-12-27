import {
  clearChatGptCredential,
  clearKimiCredential,
  clearProviderCredential,
  clearXaiCredential,
  listProviderTemplates,
  type ProviderPreset,
  readUserConfigFile,
  templateToPreset,
  upsertUserProvider,
} from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import { cancelChatGptAuth, getChatGptAuthSnapshot, startChatGptAuth, submitChatGptAuthInput } from "../chatgptOauth.js";
import { assertInitialized, type ServerContext } from "../context.js";
import { type CopilotAuthSnapshot, cancelCopilotAuth, getCopilotAuthSnapshot, startCopilotAuth } from "../copilotOauth.js";
import { cancelDeviceAuth, type DeviceAuthSnapshot, getDeviceAuthSnapshot, isDeviceFlowProvider, startDeviceAuth } from "../deviceOauth.js";
import type { ChatGptAuthSnapshot } from "../wireTypes.js";

const COPILOT_ID = "copilot";

/**
 * Persist the minted GitHub token as the `copilot` preset's apiKey — that field
 * is what `CopilotProvider` reads as `githubToken`. Keeps every other field of
 * an existing preset (model choice, capabilities) intact.
 */
async function persistCopilotToken(_ctx: ServerContext, accessToken: string, providerId = COPILOT_ID): Promise<void> {
  let preset: ProviderPreset | undefined;
  try {
    const { raw } = await readUserConfigFile();
    preset = (raw.providers as Record<string, ProviderPreset> | undefined)?.[providerId];
  } catch {
    /* fall through to the catalog template */
  }
  if (!preset) {
    const templates = await listProviderTemplates();
    const tmpl = templates.find((t) => t.id === providerId) ?? templates.find((t) => t.provider === providerId) ?? templates.find((t) => t.id === COPILOT_ID);
    if (!tmpl) {
      throw new RpcError(ErrorCode.InternalError, `provider template for "${providerId}" is missing`);
    }
    preset = templateToPreset(tmpl);
  }
  await upsertUserProvider(providerId, { ...preset, apiKey: accessToken });
}

/** Begin the GitHub device flow; resolves once the user code is available. */
export async function handleCopilotAuthStart(
  ctx: ServerContext,
  params: {
    clientId?: string | undefined;
    providerId?: string | undefined;
  } = {},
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
export async function handleDeviceAuthStart(ctx: ServerContext, params: { providerId?: string | undefined } = {}): Promise<DeviceAuthSnapshot> {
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
export function handleDeviceAuthStatus(ctx: ServerContext, params: { providerId?: string | undefined } = {}): DeviceAuthSnapshot {
  assertInitialized(ctx);
  return getDeviceAuthSnapshot(params?.providerId?.trim() ?? "");
}

/** Abort one provider's pending flow. */
export function handleDeviceAuthCancel(ctx: ServerContext, params: { providerId?: string | undefined } = {}): DeviceAuthSnapshot {
  assertInitialized(ctx);
  return cancelDeviceAuth(params?.providerId?.trim() ?? "");
}

/** Begin the ChatGPT browser PKCE flow on the server host. The authorization
 * URL and terminal state surface through the status snapshot. */
export async function handleChatGptAuthStart(ctx: ServerContext): Promise<ChatGptAuthSnapshot> {
  assertInitialized(ctx);
  return startChatGptAuth({
    onToken: (token) => persistCopilotToken(ctx, token, "openai"),
  });
}

export function handleChatGptAuthStatus(ctx: ServerContext): ChatGptAuthSnapshot {
  assertInitialized(ctx);
  return getChatGptAuthSnapshot();
}

export function handleChatGptAuthSubmit(ctx: ServerContext, params: { input: string }): ChatGptAuthSnapshot {
  assertInitialized(ctx);
  return submitChatGptAuthInput(params.input);
}

export function handleChatGptAuthCancel(ctx: ServerContext): ChatGptAuthSnapshot {
  assertInitialized(ctx);
  return cancelChatGptAuth();
}

/** Remove the provider's stored credential server-side — sign-out needs no
 * user interaction, so remote sessions round-trip it fully. Subscription
 * providers also drop their persisted OAuth bundle (refresh token included),
 * so sign-out fully detaches the account rather than just the access key. */
export async function handleProviderLogout(ctx: ServerContext, params: { providerId?: string | undefined } = {}): Promise<{ removed: boolean }> {
  assertInitialized(ctx);
  const providerId = params?.providerId?.trim() || COPILOT_ID;
  let bundleRemoved = false;
  if (providerId === "openai" || providerId === "chatgpt") {
    bundleRemoved = await clearChatGptCredential();
  } else if (providerId === "kimi") {
    bundleRemoved = await clearKimiCredential();
  } else if (providerId === "xai") {
    bundleRemoved = await clearXaiCredential();
  }
  const keyRemoved = await clearProviderCredential(providerId);
  return { removed: keyRemoved || bundleRemoved };
}

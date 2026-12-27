/**
 * Plugin-UI channel handlers. The frames a client renders always come from
 * the session's mediation host — validated at push time, mirrored here for
 * late joiners. Interaction events travel the reverse direction as plain
 * declarative data (component id + kind + value); the host validates shape,
 * ownership and liveness before anything reaches plugin code.
 */

import { ErrorCode, RpcError } from "../../rpc.js";
import { assertInitialized, type ServerContext } from "../context.js";
import { assertSessionInGrantScope, liveSessionOrThrow } from "./sessionHandlerShared.js";

/** `session/pluginUiState`: current frame mirror — newest frame per panel. */
export async function handleSessionPluginUiState(
  ctx: ServerContext,
  params: { sessionId: string },
): Promise<{
  frames: Array<{ plugin: string; panelId: string; frame: unknown }>;
}> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  await assertSessionInGrantScope(ctx, params.sessionId);
  const session = liveSessionOrThrow(ctx, params.sessionId);
  return { frames: session.pluginUiFrames() };
}

/** `session/pluginUiEvent`: post one declarative interaction event. The
 * result reports mediation refusals honestly — a malformed event shape is a
 * client-visible error, while events for vanished panels drop silently
 * (a click racing an unrender is normal operation). */
export async function handleSessionPluginUiEvent(
  ctx: ServerContext,
  params: {
    sessionId: string;
    plugin: string;
    panelId: string;
    event: unknown;
  },
): Promise<{ ok: true; refusal?: string | undefined }> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  if (typeof params.plugin !== "string" || !params.plugin) {
    throw new RpcError(ErrorCode.InvalidParams, "plugin required");
  }
  if (typeof params.panelId !== "string" || !params.panelId) {
    throw new RpcError(ErrorCode.InvalidParams, "panelId required");
  }
  await assertSessionInGrantScope(ctx, params.sessionId);
  const session = liveSessionOrThrow(ctx, params.sessionId);
  const refusal = session.deliverPluginUiEvent(params.plugin, params.panelId, params.event);
  return refusal ? { ok: true, refusal } : { ok: true };
}

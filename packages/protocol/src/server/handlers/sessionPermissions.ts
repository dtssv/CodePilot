/**
 * Permission rule handlers and respond paths. Split from handlers/session.ts.
 */

import { ErrorCode, RpcError } from "../../rpc.js";
import { assertInitialized, assertSessionCwdInGrantScope, requireSession, type ServerContext } from "../context.js";
import { liveForRequest, settlePrompt, toResolution, wasPromptSettled } from "../liveSessions.js";
import {
  type PermissionRespondParams,
  type PermissionRuleScope,
  type PermissionsAddResult,
  type PermissionsEditParams,
  type PermissionsListParams,
  type PermissionsListResult,
  type PermissionsRemoveResult,
  type QuestionRespondParams,
} from "../wireTypes.js";
import { assertRuleEffect } from "./sessionHandlerShared.js";

/** `permissions/list`: persisted rules for a scope (repo default). */
export async function handlePermissionsList(ctx: ServerContext, params: PermissionsListParams): Promise<PermissionsListResult> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  const session = requireSession(ctx, params.sessionId);
  const scope: PermissionRuleScope = params.scope === "user" ? "user" : params.scope === "session" ? "session" : "repo";
  if (scope === "session") {
    const snap = session.getSessionRuleSnapshot();
    return {
      scope,
      allow: snap.allow,
      ask: snap.ask,
      deny: snap.deny,
      escalation: snap.escalation,
    };
  }
  const rules = await session.permissions.listSavedPermissionRules(scope);
  return { scope, allow: rules.allow, ask: rules.ask, deny: rules.deny };
}

/** `permissions/add`: persist a rule and hot-apply it to the live session. */
export async function handlePermissionsAdd(ctx: ServerContext, params: PermissionsEditParams): Promise<PermissionsAddResult> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  const session = requireSession(ctx, params.sessionId);
  const effect = assertRuleEffect(params.effect);
  const rule = (params.rule ?? "").trim();
  if (!rule) throw new RpcError(ErrorCode.InvalidParams, "rule required");
  const scope: PermissionRuleScope = params.scope === "user" ? "user" : "repo";
  const path = await session.permissions.addSavedPermissionRule(rule, effect, scope);
  return { path };
}

/** `permissions/remove`: delete a persisted rule and hot-apply the removal. */
export async function handlePermissionsRemove(ctx: ServerContext, params: PermissionsEditParams): Promise<PermissionsRemoveResult> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  const session = requireSession(ctx, params.sessionId);
  const effect = assertRuleEffect(params.effect);
  const rule = (params.rule ?? "").trim();
  if (!rule) throw new RpcError(ErrorCode.InvalidParams, "rule required");
  const scope: PermissionRuleScope = params.scope === "user" ? "user" : "repo";
  const removed = await session.permissions.removeSavedPermissionRule(rule, effect, scope);
  return { removed };
}

export async function handlePermissionRespond(ctx: ServerContext, params: PermissionRespondParams): Promise<Record<string, never>> {
  const live = liveForRequest(params.requestId);
  if (live) assertSessionCwdInGrantScope(ctx, live.session);
  if (live && settlePrompt(live, params.requestId, toResolution(params.decision, params.feedback), ctx)) return {};
  // Another client/notification already answered this prompt: the late
  // approval is an idempotent no-op, never an error toast.
  if (wasPromptSettled(params.requestId)) return {};
  throw new RpcError(ErrorCode.InvalidParams, `no pending permission request: ${params.requestId}`);
}

export async function handleQuestionRespond(ctx: ServerContext, params: QuestionRespondParams): Promise<Record<string, never>> {
  const live = liveForRequest(params.requestId);
  if (live) assertSessionCwdInGrantScope(ctx, live.session);
  if (live && settlePrompt(live, params.requestId, params.answers ?? {}, ctx)) return {};
  if (wasPromptSettled(params.requestId)) return {};
  throw new RpcError(ErrorCode.InvalidParams, `no pending question request: ${params.requestId}`);
}

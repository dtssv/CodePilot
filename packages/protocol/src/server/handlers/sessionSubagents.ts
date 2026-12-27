/**
 * Subagent lifecycle handlers. Split from handlers/session.ts.
 */

import { exportSession, projectBackgroundSubagentJobs } from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import { assertInitialized, type ServerContext } from "../context.js";
import {
  type SessionSubagentControlParams,
  type SessionSubagentInterruptResult,
  type SessionSubagentListParams,
  type SessionSubagentListResult,
  type SessionSubagentWaitResult,
} from "../wireTypes.js";
import { parseExportedEvents } from "./sessionLifecycle.js";
import { assertSessionInGrantScope, liveSessionOrThrow } from "./sessionHandlerShared.js";

async function coldBackgroundSubagentJobs(sessionId: string) {
  const exported = await exportSession(sessionId, "jsonl");
  return projectBackgroundSubagentJobs(parseExportedEvents(exported));
}

/** `session/subagents/list`: live state when the writer is loaded; otherwise a
 * read-only projection from authoritative JSONL. Cold projection is not
 * reconciled because another daemon may legitimately own the live job. */
export async function handleSessionSubagentList(ctx: ServerContext, params: SessionSubagentListParams): Promise<SessionSubagentListResult> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  await assertSessionInGrantScope(ctx, params.sessionId);
  const live = ctx.sessions.get(params.sessionId);
  if (live) return { jobs: await live.subagents.listBackgroundSubagents() };
  return { jobs: await coldBackgroundSubagentJobs(params.sessionId) };
}

/** `session/subagents/wait`: terminal historical jobs resolve immediately; a
 * still-running cold job cannot be awaited because this process does not own it. */
export async function handleSessionSubagentWait(ctx: ServerContext, params: SessionSubagentControlParams): Promise<SessionSubagentWaitResult> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  if (!params.subagentSessionId) throw new RpcError(ErrorCode.InvalidParams, "subagentSessionId required");
  await assertSessionInGrantScope(ctx, params.sessionId);
  const live = ctx.sessions.get(params.sessionId);
  if (live)
    return {
      job: (await live.subagents.waitBackgroundSubagent(params.subagentSessionId)) ?? null,
    };
  const job = (await coldBackgroundSubagentJobs(params.sessionId)).find((j) => j.sessionId === params.subagentSessionId) ?? null;
  if (job?.status === "running") {
    throw new RpcError(ErrorCode.InvalidRequest, "background sub-agent is not live in this process");
  }
  return { job };
}

/** `session/subagents/interrupt`: control is intentionally live-only. */
export async function handleSessionSubagentInterrupt(ctx: ServerContext, params: SessionSubagentControlParams): Promise<SessionSubagentInterruptResult> {
  assertInitialized(ctx);
  if (!params?.sessionId) throw new RpcError(ErrorCode.InvalidParams, "sessionId required");
  if (!params.subagentSessionId) throw new RpcError(ErrorCode.InvalidParams, "subagentSessionId required");
  const session = liveSessionOrThrow(ctx, params.sessionId);
  const interrupted = await session.subagents.interruptBackgroundSubagent(params.subagentSessionId);
  const job = (await session.subagents.listBackgroundSubagents()).find((j) => j.sessionId === params.subagentSessionId) ?? null;
  return { interrupted, job };
}

import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";
import { buildSingleProvider, userMessage } from "@codepilot/core";
import { ErrorCode, RpcError } from "../../rpc.js";
import { assertInitialized, assertSessionCwdInGrantScope, type ServerContext } from "../context.js";
import { liveSessions } from "../liveSessions.js";
import type {
  EventParams,
  PromptCancelParams,
  PromptFollowupRemoveParams,
  PromptFollowupSendNowParams,
  PromptFollowupUpdateParams,
  PromptResumeParams,
  PromptResumeResult,
  PromptSendParams,
  PromptSendResult,
} from "../wireTypes.js";

export async function handlePromptSend(ctx: ServerContext, params: PromptSendParams): Promise<PromptSendResult> {
  assertInitialized(ctx);
  const session = ctx.sessions.get(params.sessionId);
  if (!session) {
    throw new RpcError(ErrorCode.SessionNotFound, `session not found: ${params.sessionId}`);
  }
  const delivery = params.delivery ?? "auto";

  // The core session owns admission and lane selection. The RPC layer only
  // observes the accepted admission, then lets execution continue in the
  // background; it must not duplicate busy/queue/steer policy here.
  return await new Promise<PromptSendResult>((resolve, reject) => {
    let accepted = false;
    void session.turns
      .prompt(params.text, params.images, params.files, {
        delivery,
        ...(params.displayAs !== undefined ? { displayAs: params.displayAs } : {}),
        onAccepted: (result: PromptSendResult["delivery"]) => {
          accepted = true;
          resolve({ delivery: result });
        },
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        if (!accepted) {
          reject(err instanceof Error ? err : new Error(message));
          return;
        }
        void ctx.peer
          .notify<EventParams>("event", {
            sessionId: session.id,
            event: withRecoveryHint({
              type: "error",
              message,
              recoverable: false,
            }),
          })
          .catch(() => {});
      });
  });
}

export async function handlePromptResume(ctx: ServerContext, params: PromptResumeParams): Promise<PromptResumeResult> {
  assertInitialized(ctx);
  const session = ctx.sessions.get(params.sessionId);
  if (!session) {
    throw new RpcError(ErrorCode.SessionNotFound, `session not found: ${params.sessionId}`);
  }
  // Crash recovery takes precedence: resume from the sealed interrupted claim
  // without adding a new user bubble.
  if (
    typeof session.lifecycle.canResumeInterrupted === "function" &&
    typeof session.lifecycle.resumeInterrupted === "function" &&
    session.lifecycle.canResumeInterrupted()
  ) {
    void session.lifecycle.resumeInterrupted().catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      void ctx.peer
        .notify<EventParams>("event", {
          sessionId: session.id,
          event: withRecoveryHint({
            type: "error",
            message,
            recoverable: false,
          }),
        })
        .catch(() => {});
    });
    return { delivery: "started" };
  }
  // Nothing to resume (no prior user turn, or the last turn ended cleanly):
  // report `noop` so the client can fall back to a normal send.
  if (!session.lifecycle.canResumeLastTurn()) {
    return { delivery: "noop" };
  }
  // Fire-and-forget: the resumed turn's events stream back as `event`
  // notifications, exactly like a normal prompt.
  void session.lifecycle.resumeLastTurn().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    void ctx.peer
      .notify<EventParams>("event", {
        sessionId: session.id,
        event: withRecoveryHint({ type: "error", message, recoverable: false }),
      })
      .catch(() => {});
  });
  return { delivery: "started" };
}

export async function handlePromptFollowupRemove(ctx: ServerContext, params: PromptFollowupRemoveParams): Promise<Record<string, never>> {
  assertInitialized(ctx);
  const session = ctx.sessions.get(params.sessionId);
  if (!session) {
    throw new RpcError(ErrorCode.SessionNotFound, `session not found: ${params.sessionId}`);
  }
  session.followups.removeFollowUp(params.id);
  return {};
}

export async function handlePromptFollowupUpdate(ctx: ServerContext, params: PromptFollowupUpdateParams): Promise<Record<string, never>> {
  assertInitialized(ctx);
  const session = ctx.sessions.get(params.sessionId);
  if (!session) {
    throw new RpcError(ErrorCode.SessionNotFound, `session not found: ${params.sessionId}`);
  }
  if (typeof session.followups.updateFollowUp === "function") {
    session.followups.updateFollowUp(params.id, params.text);
  }
  return {};
}

export async function handlePromptFollowupSendNow(
  ctx: ServerContext,
  params: PromptFollowupSendNowParams,
): Promise<{
  delivery: "steered" | "started" | "queued" | "rejected" | "missing";
}> {
  assertInitialized(ctx);
  const session = ctx.sessions.get(params.sessionId);
  if (!session) {
    throw new RpcError(ErrorCode.SessionNotFound, `session not found: ${params.sessionId}`);
  }
  if (typeof session.followups.sendFollowUpNow !== "function") {
    return { delivery: "missing" };
  }
  const result = await session.followups.sendFollowUpNow(params.id);
  if (result === false) return { delivery: "missing" };
  return { delivery: result };
}

export async function handlePromptCancel(ctx: ServerContext, params: PromptCancelParams): Promise<Record<string, never>> {
  assertInitialized(ctx);
  const session = ctx.sessions.get(params.sessionId);
  if (!session) {
    throw new RpcError(ErrorCode.SessionNotFound, `session not found: ${params.sessionId}`);
  }
  session.lifecycle.cancel();
  return {};
}
/**
 * `permission/explain` — a one-shot model call explaining a pending tool call
 * to the user deciding whether to approve it. Deliberately small-model and
 * short-output: this fires from inside a permission prompt, so latency and
 * cost both matter. Follows the git commit-message precedent for provider
 * construction and rate-limit patience.
 */
export async function handlePermissionExplain(
  ctx: ServerContext,
  params: {
    sessionId: string;
    toolName: string;
    input?: unknown | undefined;
    reason?: string | undefined;
  },
): Promise<{ explanation: string }> {
  assertInitialized(ctx);
  const live = liveSessions.get(params.sessionId);
  const session = live?.session ?? ctx.sessions.get(params.sessionId);
  if (!session) throw new RpcError(ErrorCode.SessionNotFound, `session not found: ${params.sessionId}`);
  assertSessionCwdInGrantScope(ctx, session);

  const patientRetry = {
    retryAbortOnDelayMs: 0,
    maxRetries: 3,
    baseRetryDelayMs: 1000,
  };
  let provider: ReturnType<typeof buildSingleProvider>;
  let model: string;
  try {
    const cfg = { ...session.meta.getConfig(), ...patientRetry };
    provider = buildSingleProvider(cfg);
    model = provider.smallModel || session.models.getModel() || provider.defaultModel;
  } catch (err) {
    throw new RpcError(ErrorCode.InternalError, `no model configured for explanations: ${err instanceof Error ? err.message : String(err)}`);
  }

  const systemPrompt =
    "You explain a coding agent's pending tool call to the user deciding whether to approve it. " +
    "Answer in 3-5 short lines, plain text, no preamble: (1) what the call does, " +
    "(2) why the agent likely wants it, (3) risk: low/medium/high and one reason — " +
    "call out data loss, irreversibility, network egress, or secret exposure when present.";
  const inputText = (() => {
    try {
      return JSON.stringify(params.input ?? {}, null, 1).slice(0, 4000);
    } catch {
      return String(params.input);
    }
  })();
  const prompt = `Tool: ${params.toolName}\n${params.reason ? `Agent's stated reason: ${params.reason}\n` : ""}Input:\n${inputText}`;

  let text = "";
  try {
    for await (const ev of provider.stream({
      model,
      systemPrompt,
      messages: [userMessage(prompt)],
      maxTokens: 300,
    })) {
      if (ev.kind === "text_delta") text += ev.text;
      else if (ev.kind === "error") throw new Error(ev.message);
    }
  } catch (err) {
    throw new RpcError(ErrorCode.InternalError, `explanation failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const explanation = text.trim();
  if (!explanation) throw new RpcError(ErrorCode.InternalError, "model returned an empty explanation");
  return { explanation };
}

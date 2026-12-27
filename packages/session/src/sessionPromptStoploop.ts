import type { PromptMutationsSlice, PromptOperationsSlice, PromptSessionSlice, PromptStateSlice } from "./promptGroups.js";
// Stop-hook continue loop: when a Stop hook or the built-in stopVerify gate
// blocks ending the turn, re-enter the agent with the reason as feedback
// (`systemContinue` — model-only, never a persisted user bubble), capped so a
// false negative cannot spin forever. User cancel breaks out regardless.

import type { AgentRuntime } from "@codepilot/agentloop/runtime.js";
import type { AgentDeps } from "@codepilot/agentloop/agent.js";
import type { ImageAttachment, SavedUpload } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";
import {
  buildStopTranscriptHint,
  effectiveStopVerifyMode,
  resolveStopVerifyForceContinue,
  runBuiltinStopVerify,
  STOP_VERIFY_ADVICE_PREFIX,
} from "@codepilot/agentloop/stopVerify.js";
import { DEFAULT_STOP_HOOK_BLOCK_CAP, DEFAULT_STOP_VERIFY_FORCE_CAP } from "./sessionHelpers.js";
import { firstTitleWorthyUserText, isWeakTitleSource } from "@codepilot/context/sessionTitle.js";
import { withRecoveryHint } from "@codepilot/contracts/errorRecovery.js";

export async function runStopHookContinueLoop(
  pState: PromptStateSlice,
  pMut: PromptMutationsSlice,
  pOps: PromptOperationsSlice,
  pCtx: PromptSessionSlice,
  runtime: AgentRuntime,
  deps: AgentDeps,
  initial: { text: string; images: ImageAttachment[]; files: SavedUpload[] },
  resume: boolean,
  userEmittedEarly: boolean,
  initialSystemContinue?: string,
): Promise<void> {
  // Stop-hook continue loop: when a Stop hook blocks ending the turn,
  // re-enter the agent with the reason as feedback (capped).
  const stopCap =
    typeof pState.config.stopHookBlockCap === "number" && pState.config.stopHookBlockCap >= 0 ? pState.config.stopHookBlockCap : DEFAULT_STOP_HOOK_BLOCK_CAP;
  let stopHookActive = false;
  let stopContinueCount = 0;
  let turnText = initial.text;
  let turnImages = initial.images;
  let turnFiles = initial.files;

  let firstPass = true;
  for (;;) {
    // Continues after Stop/stopVerify inject feedback for the model only
    // (`systemContinue`) — never as a persisted user bubble.
    const isStopContinue = stopContinueCount > 0;
    // Resume applies only to the FIRST re-entry: it re-engages the model
    // on the existing transcript with no new user event. Later passes are
    // Stop-hook continues, which use `systemContinue` instead.
    const isResume = resume && firstPass && !isStopContinue;
    // The user event was already appended+surfaced above; only the first
    // pass of a fresh prompt must suppress the loop's own emit.
    const alreadyEmitted = userEmittedEarly && firstPass && !isStopContinue;
    const useInitialSystemContinue = initialSystemContinue !== undefined && firstPass && !isStopContinue;
    firstPass = false;
    const run = await runtime.prompt(
      {
        history: [...pState.events],
        userText: isStopContinue || useInitialSystemContinue ? "" : turnText,
        ...(isResume ? { resume: true } : {}),
        ...(alreadyEmitted ? { userAlreadyEmitted: true } : {}),
        ...(isStopContinue
          ? { systemContinue: turnText }
          : useInitialSystemContinue
            ? { systemContinue: initialSystemContinue }
            : {
                images: turnImages.length > 0 ? turnImages : undefined,
                files: turnFiles.length > 0 ? turnFiles : undefined,
              }),
      },
      deps,
    );
    pMut.setLastStopReason(run.stopReason);

    // The interrupt-recovery guidance (if any) has now reached the model.
    pMut.setResumedFromInterrupt(false);

    if (pState.title == null && stopContinueCount === 0) {
      // Always title from the first real user prompt in the transcript —
      // never the current nudge ("继续" / "ok") — so the sidebar title tracks
      // the actual request even when the first turn produced no title.
      const source = firstTitleWorthyUserText(pState.persisted) ?? firstTitleWorthyUserText(pState.events) ?? initial.text;
      if (!isWeakTitleSource(source)) {
        await pOps.refreshTitle(source);
      }
    }

    await pOps.maybeCompact();
    // End-of-turn: refresh plan / sandbox notes / permission tail only.
    // Full rebuild would re-snapshot git+memory and bust the cached prefix
    // even when nothing stable changed (memoryIndexDirty gates a full rebuild
    // on the next prompt() entry above).
    await pOps.rebuildSystemPrompt({ scope: "volatile" }).catch(() => undefined);

    // User cancel: do not let Stop hooks force a continue.
    if (pState.cancelController?.signal.aborted) break;

    // stopVerify is strictly opt-in: it runs only when the user set a mode
    // ("prompt"/"tests"/true). No automatic "modified code → run tests"
    // upgrade. See `effectiveStopVerifyMode`.
    const stopMode = effectiveStopVerifyMode({
      configured: pState.config.stopVerify,
    });
    // By default the built-in verdict is advisory (non-blocking notice). Only
    // the object form `{ mode, forceContinue: true }` re-runs the turn on a
    // negative verdict, and then with a lower default cap so a false negative
    // still can't spin to the full Stop-hook cap.
    const stopForceContinue = resolveStopVerifyForceContinue(pState.config.stopVerify);
    const builtinStopCap =
      typeof pState.config.stopHookBlockCap === "number" && pState.config.stopHookBlockCap >= 0
        ? pState.config.stopHookBlockCap
        : DEFAULT_STOP_VERIFY_FORCE_CAP;
    const hasUserStop = pOps.hooks.hasHooks("Stop");
    if (stopMode === "off" && !hasUserStop) break;

    const stopPayload = {
      reason: stopContinueCount === 0 ? "prompt_completed" : "stop_hook_continue",
      stop_hook_active: stopHookActive,
      stop_continue_count: stopContinueCount,
      stop_continue_cap: stopForceContinue ? builtinStopCap : stopCap,
      session_id: pCtx.id,
      transcript_hint: buildStopTranscriptHint([...pState.events]),
    };

    // Built-in validity gate first, then user-configured Stop hooks.
    let stopResult: import("@codepilot/hooks/hooks.js").PreHookResult =
      stopMode === "off"
        ? { action: "allow", warnings: [] }
        : await runBuiltinStopVerify(
            stopMode,
            {
              cwd: pCtx.cwd,
              ...stopPayload,
              resolvers: pOps.hooks.getResolvers(),
            },
            { forceContinue: stopForceContinue },
          ).catch((): import("@codepilot/hooks/hooks.js").PreHookResult => ({
            action: "allow",
            warnings: ["built-in stopVerify threw; ignored"],
          }));

    if (stopResult.action !== "block" && hasUserStop) {
      stopResult = await pOps.hooks.runStop(stopPayload).catch((): import("@codepilot/hooks/hooks.js").PreHookResult => ({
        action: "allow",
        warnings: ["Stop hook threw; ignored"],
      }));
    }

    for (const w of stopResult.warnings) {
      // Soft skips / rate-limit noise from stopVerify stay off the transcript.
      if (/rate.?limit|\b429\b|skipped|no prompt resolver/i.test(w)) continue;
      // Advisory verdicts (forceContinue off) are notices, not failures:
      // the turn still ended; surface the concern for the user to act on.
      const isAdvice = w.startsWith(STOP_VERIFY_ADVICE_PREFIX);
      const message = isAdvice ? `${w} (advisory — the turn ended; set stopVerify.forceContinue to re-run instead)` : w;
      const ev: Event = withRecoveryHint({
        type: "error",
        message,
        recoverable: true,
      });
      pMut.appendEvent(ev);
      await pCtx.persistEvent(ev).catch(() => undefined);
      pCtx.notify(ev);
    }

    if (stopResult.action !== "block") break;

    // Forced continues use the lower built-in cap; user Stop hooks use the
    // full configured cap.
    const effectiveCap = stopForceContinue ? builtinStopCap : stopCap;
    if (stopContinueCount >= effectiveCap) {
      const ev: Event = withRecoveryHint({
        type: "error",
        message: `Stop verify kept blocking after ${effectiveCap} continue(s); ending the turn (set stopHookBlockCap to raise the limit, or stopVerify: "off").`,
        recoverable: true,
      });
      pMut.appendEvent(ev);
      await pCtx.persistEvent(ev).catch(() => undefined);
      pCtx.notify(ev);
      break;
    }

    stopContinueCount += 1;
    stopHookActive = true;
    const reason = stopResult.reason?.trim() || "Stop verify blocked ending this turn without a reason.";
    // UI-only progress event (not persisted).
    pCtx.notify({
      type: "stop_continue",
      count: stopContinueCount,
      cap: effectiveCap,
      reason,
    });
    turnText =
      `<stop_hook_continue count="${stopContinueCount}" cap="${stopCap}">\n` +
      `${reason}\n` +
      `Address this feedback, then finish the task. Do not stop until the ` +
      `concern is resolved or you must ask the user a clarifying question.\n` +
      `</stop_hook_continue>`;
    turnImages = [];
    turnFiles = [];
  }
}

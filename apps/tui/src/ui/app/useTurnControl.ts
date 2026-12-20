// Turn control extracted from App.tsx: the submit pipeline (slash-command
// admission, busy/idle prompt dispatch, staged-image/paste token expansion),
// cancel-with-reclaim, queued-follow-up take-back, and the exit path. One
// concept: the lifecycle of a user turn. The context object is wide because
// the slash-command surface legitimately reaches most of the app's overlays
// and mode appliers — moving the cluster as a unit keeps every useCallback
// dependency array verbatim, so closure semantics are unchanged by construction.

import React from "react";
import {
  abortUserBash,
  listMcpPromptSlashCommands,
  killAllJobs,
  type SessionPublic,
} from "@codepilot/core";
import { executeSlashCommand, type SlashCommandHost } from "./commandHandlers.js";
import { expandPasteTokens } from "../pasteTokens.js";
import { reclaimablePrompt } from "../state.js";
import type { TuiAction } from "../stateCore.js";


const IMAGE_TOKEN_RE = /\[image #(\d+)\]/g;

/** Staged images whose tokens still appear in the text, in token order. */
export function imagesForTokens(
  text: string,
  staged: ReadonlyMap<number, import("@codepilot/core").ImageAttachment>,
): import("@codepilot/core").ImageAttachment[] {
  const out: import("@codepilot/core").ImageAttachment[] = [];
  const seen = new Set<number>();
  for (const m of text.matchAll(IMAGE_TOKEN_RE)) {
    const n = Number(m[1]);
    const img = staged.get(n);
    if (img && !seen.has(n)) {
      seen.add(n);
      out.push(img);
    }
  }
  return out;
}

/** Count of tokens in the input backed by staged bytes (for the hint chip). */
export function countImageTokens(text: string, staged: ReadonlyMap<number, unknown>): number {
  return [...text.matchAll(IMAGE_TOKEN_RE)].filter((m) => staged.has(Number(m[1]))).length;
}

export interface TurnControlCtx {
  session: SessionPublic;
  controller: SlashCommandHost["controller"];
  setController: React.Dispatch<React.SetStateAction<SlashCommandHost["controller"]>>;
  setSession: React.Dispatch<React.SetStateAction<SessionPublic>>;
  cwd: string;
  customCommands: SlashCommandHost["customCommands"];
  state: import("../stateCore.js").TuiState;
  dispatch: React.Dispatch<TuiAction>;
  permissionBridge: SlashCommandHost["permissionBridge"];
  questionBridge: SlashCommandHost["questionBridge"];
  webServerRef: React.MutableRefObject<import("@codepilot/protocol/ws").WebSocketServerHandle | null>;
  setShowConnect: SlashCommandHost["setShowConnect"];
  setShowSetup: SlashCommandHost["setShowSetup"];
  setModelPickerRows: SlashCommandHost["setModelPickerRows"];
  setShowModelPicker: SlashCommandHost["setShowModelPicker"];
  setShowHelp: SlashCommandHost["setShowHelp"];
  setDiffViewer: SlashCommandHost["setDiffViewer"];
  setInvocationViewer: SlashCommandHost["setInvocationViewer"];
  setTaskViewer: SlashCommandHost["setTaskViewer"];
  setSelectOverlay: SlashCommandHost["setSelectOverlay"];
  setTextOverlay: SlashCommandHost["setTextOverlay"];
  jumpToEntry: SlashCommandHost["jumpToEntry"];
  findStateRef: SlashCommandHost["findStateRef"];
  setHistoryEpoch: SlashCommandHost["setHistoryEpoch"];
  applyProvider: SlashCommandHost["applyProvider"];
  applyPermissionMode: SlashCommandHost["applyPermissionMode"];
  applyPreset: SlashCommandHost["applyPreset"];
  applyAgentMode: SlashCommandHost["applyAgentMode"];
  applyTheme: SlashCommandHost["applyTheme"];
  applyVim: SlashCommandHost["applyVim"];
  openSessionPicker: SlashCommandHost["openSessionPicker"];
  openTreePicker: SlashCommandHost["openTreePicker"];
  reloadCustomCommands: SlashCommandHost["reloadCustomCommands"];
  refreshTranscript: SlashCommandHost["refreshTranscript"];
  runGoal: SlashCommandHost["runGoal"];
  resumeSessionById: SlashCommandHost["resumeSessionById"];
  pasteStoreRef: React.MutableRefObject<Map<number, string>>;
  stagedImagesRef: React.MutableRefObject<Map<number, import("@codepilot/core").ImageAttachment>>;
  inputRef: React.MutableRefObject<string>;
  imageCounterRef: React.MutableRefObject<number>;
  initialPrompt: string | undefined;
}

export function useTurnControl(ctx: TurnControlCtx): {
  doSubmit: (text: string, delivery?: "auto" | "queue" | "steer" | "interrupt") => Promise<void>;
  doCancel: () => void;
  takeBackQueued: () => string | undefined;
} {
  const {
    session, controller, cwd, customCommands, state, dispatch, permissionBridge, questionBridge,
    webServerRef, setShowConnect, setShowSetup, setModelPickerRows, setShowModelPicker, setShowHelp,
    setDiffViewer, setInvocationViewer, setTaskViewer, setSelectOverlay, setTextOverlay, jumpToEntry,
    findStateRef, setHistoryEpoch, setController, setSession, applyProvider,
    applyPermissionMode, applyPreset, applyAgentMode, applyTheme, applyVim, openSessionPicker,
    openTreePicker, reloadCustomCommands, refreshTranscript, runGoal, resumeSessionById, pasteStoreRef,
    stagedImagesRef, inputRef, imageCounterRef, initialPrompt,
  } = ctx;

  const doSubmit = React.useCallback(
    async (text: string, delivery: "auto" | "queue" | "steer" | "interrupt" = "auto") => {
      const taken = new Set(customCommands.map((c) => c.name.toLowerCase()));
      const slash = await executeSlashCommand(text, {
        session,
        controller,
        cwd,
        customCommands: [
          ...customCommands,
          ...listMcpPromptSlashCommands(session.introspection.getMcpManager(), { takenNames: taken }),
        ],
        state: {
          permissionMode: state.permissionMode,
          agentMode: state.agentMode,
          plan: state.plan,
          rows: state.rows,
          busy: state.busy,
          model: state.model,
          providerId: state.providerId,
          reasoningEffort: state.reasoningEffort,
        },
        dispatch,
        permissionBridge,
        questionBridge,
        webServerRef,
        setShowConnect,
        setShowSetup,
        setModelPickerRows,
        setShowModelPicker,
        setShowHelp,
        setDiffViewer,
        setInvocationViewer,
        setTaskViewer,
        setSelectOverlay,
        setTextOverlay,
        jumpToEntry,
        findStateRef,
        setHistoryEpoch,
        setExitPending,
        setController,
        setSession,
        applyProvider,
        applyPermissionMode,
        applyPreset,
        applyAgentMode,
        applyTheme,
        applyVim,
        openSessionPicker,
        openTreePicker,
        reloadCustomCommands,
        refreshTranscript,
        runGoal,
        resumeSessionById,
      });
      let displayAs: string | undefined;
      if (slash !== null) {
        if (slash.kind === "done") return;
        text = slash.text;
        displayAs = slash.displayAs;
      }
 // Real prompt dispatch.
      // Clear any lingering status notice (e.g. the setup/connect summary) so
      // it does not stay pinned below the transcript once a new turn begins.
      dispatch({ type: "set-notice", text: undefined });
      try {
        if (state.busy) {
          // Busy input must go through prompt admission, not the low-level
          // steer queue: hooks, upload validation and durable inbox admission
          // belong to the same path for local and remote sessions.
          const expandedText = expandPasteTokens(text, pasteStoreRef.current);
          // Image tokens are scanned in the pre-expansion input: pasted
          // payload is opaque text, never an attachment reference.
          const staged = imagesForTokens(text, stagedImagesRef.current);
          const admission = await session.turns.prompt(expandedText, staged.length ? staged : undefined, undefined, { delivery, ...(displayAs ? { displayAs } : {}) });
          // Attachment pools drop only once input is accepted: a rejected
          // admission restores the text, tokens and stores intact.
          if (admission !== "rejected") {
            if (stagedImagesRef.current.size) stagedImagesRef.current.clear();
            if (pasteStoreRef.current.size) pasteStoreRef.current.clear();
          }
          if (admission === "steered") {
            dispatch({
              type: "set-notice",
              text: delivery === "interrupt" ? "Interrupting to apply now." : "Will apply after the current step.",
            });
          } else if (admission === "rejected") {
            dispatch({ type: "set-notice", text: "Input was rejected; nothing was queued." });
            if (inputRef.current.trim().length === 0) {
              inputRef.current = text;
              dispatch({ type: "set-input", value: text });
            }
          }
          return;
        }
        dispatch({ type: "set-busy", busy: true });
        dispatch({ type: "set-status", status: "thinking" });
        const expandedText = expandPasteTokens(text, pasteStoreRef.current);
        if (pasteStoreRef.current.size) pasteStoreRef.current.clear();
        const staged = imagesForTokens(text, stagedImagesRef.current);
        if (stagedImagesRef.current.size) {
          stagedImagesRef.current.clear();
        }
        await session.turns.prompt(expandedText, staged.length ? staged : undefined, undefined, { delivery, ...(displayAs ? { displayAs } : {}) });
      } catch (err: unknown) {
        dispatch({
          type: "set-notice",
          text: `Prompt error: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        const stillBusy =
          typeof (session as unknown as { turns?: { isBusy?: () => boolean } }).turns?.isBusy === "function"
            ? (session as unknown as { turns: { isBusy: () => boolean } }).turns.isBusy()
            : false;
        if (!stillBusy && !state.busy) {
          /* idle path clears below */
        }
        if (!stillBusy) {
          dispatch({ type: "set-busy", busy: false });
          dispatch({ type: "set-status", status: "idle" });
        }
      }
    },
    [
      session,
      controller,
      cwd,
      state.busy,
      state.plan,
      state.rows,
      state.permissionMode,
      state.agentMode,
      customCommands,
      applyProvider,
      applyPermissionMode,
      applyPreset,
      applyAgentMode,
      applyVim,
      runGoal,
      openSessionPicker,
      openTreePicker,
      reloadCustomCommands,
      refreshTranscript,
      resumeSessionById,
    ],
  );

 // 4. Initial prompt.
  const initialSubmittedRef = React.useRef(false);
  React.useEffect(() => {
    if (initialSubmittedRef.current) return;
    if (initialPrompt === undefined || initialPrompt.trim() === "") return;
    initialSubmittedRef.current = true;
    void doSubmit(initialPrompt);
 // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

 // 5. Cancel handler (Ctrl+C).
  const doCancel = React.useCallback(() => {
    if (state.busy || state.status === "waiting_permission" || state.status === "waiting_question") {
      // Cancelling before the model produced anything means the prompt was
      // never really answered — take it back into the composer so it can be
      // rephrased and sent again rather than dying as an empty bubble. The
      // rewind is non-destructive (append-only marker), and files are left
      // alone because no tool can have run before the first output. Waiting
      // states are excluded by construction: a permission or question means
      // a tool call already happened. Requires an empty composer — restoring
      // over typed text would destroy work.
      const target =
        state.input.trim() === "" &&
        state.status !== "waiting_permission" &&
        state.status !== "waiting_question"
          ? reclaimablePrompt(state.rows)
          : undefined;
      const rewinder = session as unknown as {
        rewindConversation?: (
          id: string,
          opts: { files: boolean },
        ) => Promise<{ text: string; images?: import("@codepilot/core").ImageAttachment[] }>;
      };
      const canReclaim = target !== undefined && typeof rewinder.rewindConversation === "function";
      try {
        session.lifecycle.cancel();
        if (!canReclaim) dispatch({ type: "set-notice", text: "(cancelling…)" });
      } catch (err: unknown) {
        dispatch({
          type: "set-notice",
          text: `Cancel failed: ${err instanceof Error ? err.message : String(err)}`,
        });
        return;
      }
      if (canReclaim && target) {
        void (async () => {
          // The rewind refuses while the turn is still unwinding — retry
          // through a short deadline; cancellation of a turn that never
          // produced output settles fast (one in-flight stream at most).
          const deadline = Date.now() + 3_000;
          for (;;) {
            try {
              const r = await rewinder.rewindConversation!(target.id, { files: false });
              dispatch({ type: "clear" });
              setHistoryEpoch((n) => n + 1);
              // Attached images re-stage as fresh composer tokens — positions
              // inside the original text are not recoverable, so they append
              // at the end; the bytes themselves are preserved exactly.
              let restored = r.text;
              for (const img of r.images ?? []) {
                const n = ++imageCounterRef.current;
                stagedImagesRef.current.set(n, img);
                restored += `${restored.endsWith(" ") || restored === "" ? "" : " "}[image #${n}]`;
              }
              if (restored.trim() !== "") dispatch({ type: "set-input", value: restored });
              dispatch({ type: "set-notice", text: "(message back in composer — edit and send again)" });
              return;
            } catch (err: unknown) {
              const unwinding = err instanceof Error && /while a turn is running/.test(err.message);
              if (!unwinding || Date.now() > deadline) {
                dispatch({ type: "set-notice", text: "(cancelled)" });
                return;
              }
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
          }
        })();
      }
      return;
    }
    // Idle with a user shell command still running: Ctrl+C kills the command,
    // not the app — the terminal reflex users actually have. The aborted
    // execution still records its partial output with cancelled: true.
    const bashRunning = state.rows.some((r) => r.kind === "user-bash" && r.running);
    if (bashRunning) {
      void (async () => {
        try {
          const remote = session as unknown as { abortUserBash?: () => Promise<{ killed: number }> };
          if (typeof remote.abortUserBash === "function") {
            await remote.abortUserBash();
          } else {
            abortUserBash(session as never);
          }
          dispatch({ type: "set-notice", text: "(killing shell command…)" });
        } catch (err: unknown) {
          dispatch({
            type: "set-notice",
            text: `Kill failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      })();
      return;
    }
    setExitPending(true);
  }, [state.busy, state.status, state.rows, state.input, session]);

  // Take the newest queued follow-up back into the composer (Up on the first
  // input line). The server-side queue is the source of truth; removing here
  // makes the mirror event shrink the dock on the next render.
  const takeBackQueued = React.useCallback((): string | undefined => {
    const items = state.followUps;
    if (items.length === 0) return undefined;
    const last = items[items.length - 1]!;
    // The prop is typed as the core Session class but at runtime is always a
    // RemoteSession (the TUI only ever talks to the daemon), whose removeFollowUp
    // is the async RPC wrapper — hence the unknown cast.
    const removable = session as unknown as { removeFollowUp?: (id: string) => Promise<void> };
    if (typeof removable.removeFollowUp !== "function") return undefined;
    void removable.removeFollowUp(last.id).catch(() => {});
    return last.text;
  }, [state.followUps, session]);

 // 6. Exit.
  const [exitPending, setExitPending] = React.useState(false);
  React.useEffect(() => {
    if (!exitPending) return;
    void (async () => {
      try {
        await session.lifecycle.dispose();
      } catch {
 /* ignore */
      }
      // Tear down the web server /web started in-process, clearing serve.json.
      if (webServerRef.current) {
        try {
          await webServerRef.current.close();
          const { clearServeInfo } = await import("@codepilot/protocol/serve-info");
          await clearServeInfo();
        } catch {
 /* best-effort */
        }
      }
      await killAllJobs().catch(() => {});
 // Compact the persistent prompt history on the way out.
      try {
        const { compactHistory } = await import("../history.js");
        compactHistory();
      } catch {
 /* best-effort */
      }
      process.exit(0);
    })();
  }, [exitPending, session]);
  return { doSubmit, takeBackQueued, doCancel };
}

// Session action callbacks exposed by useCodepilot. Split into focused hooks
// called in the same order as the inline callback sequence they replace.

import type { AgentMode, ImageAttachment, PromptFile } from "@codepilot/core";
import { useCallback } from "react";
import { forkNoticeCopy } from "@codepilot/ui-kit";
import { t } from "../i18n.js";
import { loadReasoningEffort, saveDefaultAgentMode, saveEndpointPref } from "../prefs.js";
import { describeError } from "../protocol/client.js";
import type { CodepilotFoundation } from "./useCodepilotFoundation.js";
import type { CodepilotRuntime } from "./useCodepilotRuntime.js";
import type { BranchNodeInfo } from "./useCodepilot.js";
import { endsInError, lastUserPrompt } from "./selectors.js";

type NewSession = (mode?: AgentMode) => Promise<string | undefined>;

function useSessionLifecycleActions(foundation: CodepilotFoundation, runtime: CodepilotRuntime) {
  const { client, live, dispatch, refreshSessions } = foundation;
  const { applyPreferredModel, syncEndpoint, warnSandboxStatus, openResumedSessionRef, applyResumeResult } = runtime;

  // biome-ignore lint/correctness/useExhaustiveDependencies: lifecycle callbacks read live.current through the latest closure
  const newSession = useCallback(
    async (mode?: AgentMode) => {
      const cwd = live.current.cwd;
      if (!cwd) {
        dispatch({ type: "notice", text: t("Open a workspace folder first.") });
        return undefined;
      }
      const agentMode = mode ?? live.current.agentMode;
      try {
        // What the picker shows is what new chat must use. Workspace select
        // restores prefs into live.current.model; passing model explicitly keeps
        // the server session-history sticky aligned with that display.
        let model = live.current.model;
        let providerId = live.current.providerId;
        if (!model) {
          await applyPreferredModel(cwd);
          model = live.current.model;
          providerId = live.current.providerId;
        }
        const pin = !!model;
        const sessionId = await client.newSession({
          cwd,
          agentMode,
          ...(pin ? { model } : {}),
        });
        live.current = { ...live.current, sessionId, agentMode };
        dispatch({ type: "session-opened", sessionId, agentMode });
        void warnSandboxStatus(sessionId);
        if (pin && model && providerId) {
          try {
            const effort = loadReasoningEffort(model, providerId);
            const result = await client.setModel(sessionId, model, providerId, effort === undefined ? null : effort);
            const next = {
              model: result.model,
              providerId: result.providerId ?? providerId,
            };
            dispatch({ type: "endpoint", ...next });
            live.current = { ...live.current, ...next };
            saveEndpointPref(cwd, next);
          } catch {
            void syncEndpoint(sessionId);
          }
        } else {
          void syncEndpoint(sessionId);
        }
        void refreshSessions();
        return sessionId;
      } catch (err) {
        dispatch({ type: "notice", text: describeError(err) });
        return undefined;
      }
    },
    [client, refreshSessions, syncEndpoint, applyPreferredModel, warnSandboxStatus, dispatch, live.current.model, live.current.cwd, live],
  );

  const resumeSession = useCallback(
    async (id: string) => {
      try {
        // Do not switch workspace on resume — cwd is fixed until the user
        // explicitly opens/changes the folder.
        await openResumedSessionRef.current(id, { redirected: false });
        live.current = { ...live.current, sessionId: id };
      } catch (err) {
        dispatch({ type: "notice", text: describeError(err) });
      }
    },
    [live.current, openResumedSessionRef.current, dispatch, live],
  );

  const forkSession = useCallback(async () => {
    const id = live.current.sessionId;
    if (!id) return;
    try {
      const forked = await client.fork(id);
      const res = await client.resumeSession(forked);
      live.current = { ...live.current, sessionId: res.sessionId };
      applyResumeResult(res, forkNoticeCopy());
      await refreshSessions();
    } catch (err) {
      dispatch({ type: "notice", text: describeError(err) });
    }
  }, [client, refreshSessions, applyResumeResult, dispatch, live.current, live]);

  // Point-fork at a rendered user message: the fork's history ends right
  // before that message (the same exclusive cutoff the fork-points picker
  // consumes), so the next prompt in the copy replaces it. The original
  // session stays untouched.
  const forkAtUserMessage = useCallback(
    async (messageId: string, _opts?: { before?: boolean }) => {
      const id = live.current.sessionId;
      if (!id) return false;
      try {
        const points = await client.forkPoints(id);
        const point = points.find((p) => p.id === messageId);
        if (!point) {
          dispatch({
            type: "notice",
            text: t("This message cannot be forked at"),
          });
          return false;
        }
        // Fork points are exclusive cutoffs: the copy ends before this message.
        const forked = await client.fork(id, point.index);
        const res = await client.resumeSession(forked);
        live.current = { ...live.current, sessionId: res.sessionId };
        applyResumeResult(res, forkNoticeCopy());
        await refreshSessions();
        return true;
      } catch (err) {
        dispatch({ type: "notice", text: describeError(err) });
        return false;
      }
    },
    [client, refreshSessions, applyResumeResult, live, dispatch],
  );

  const searchSessions = useCallback((query: string) => client.searchSessions(query), [client]);

  return {
    newSession,
    resumeSession,
    forkSession,
    forkAtUserMessage,
    searchSessions,
  };
}

function useSessionFileActions(foundation: CodepilotFoundation, runtime: CodepilotRuntime) {
  const { client, live, dispatch, refreshSessions } = foundation;
  const { applyResumeResult } = runtime;

  const undoFileEdit = useCallback(async () => {
    const id = live.current.sessionId;
    if (!id) return;
    try {
      const r = await client.undoSession(id);
      dispatch({ type: "notice", text: t("undo: {label}").replaceAll("{label}", r.label) });
    } catch {
      dispatch({ type: "notice", text: t("Nothing to undo.") });
    }
  }, [client, dispatch, live.current.sessionId]);

  const redoFileEdit = useCallback(async () => {
    const id = live.current.sessionId;
    if (!id) return;
    try {
      const r = await client.redoSession(id);
      dispatch({ type: "notice", text: t("redo: {label}").replaceAll("{label}", r.label) });
    } catch {
      dispatch({ type: "notice", text: t("Nothing to redo.") });
    }
  }, [client, live.current.sessionId, dispatch]);

  const getBranchTree = useCallback(async (): Promise<BranchNodeInfo[]> => {
    const id = live.current.sessionId;
    if (!id) return [];
    const { nodes } = await client.branchTree(id);
    return nodes;
  }, [client, live.current.sessionId]);

  const branchTo = useCallback(
    async (nodeId: string) => {
      const id = live.current.sessionId;
      if (!id) return;
      try {
        await client.branch(id, nodeId);
        const res = await client.resumeSession(id);
        applyResumeResult(res, t("Branch switched"));
        await refreshSessions();
      } catch (err) {
        dispatch({ type: "notice", text: describeError(err) });
      }
    },
    [client, refreshSessions, applyResumeResult, live.current.sessionId, dispatch],
  );

  return { undoFileEdit, redoFileEdit, getBranchTree, branchTo };
}

function useSessionMessagingActions(foundation: CodepilotFoundation, newSession: NewSession) {
  const { client, live, dispatch, refreshSessions } = foundation;

  const sendTo = useCallback(
    async (sessionId: string, text: string, images?: ImageAttachment[], files?: PromptFile[], delivery?: "auto" | "queue" | "steer", displayAs?: string) => {
      dispatch({ type: "sending" });
      let res: { delivery?: "started" | "queued" | "steered" | "rejected" } | undefined;
      try {
        res = await client.send(sessionId, text, images, files, delivery, displayAs);
      } catch (err) {
        dispatch({ type: "notice", text: describeError(err) });
        // Only force idle when we were not mid-run; a failed inject must not
        // look like the whole task stopped.
        if (delivery !== "steer") {
          dispatch({
            type: "event",
            event: { type: "status", status: "idle" },
          });
        }
        throw err;
      }
      if (res?.delivery === "rejected") {
        dispatch({
          type: "notice",
          text: t("Input was rejected; nothing was queued"),
        });
        // Composer catch paths restore the draft. A rejected admission must
        // behave like a failed send, not like accepted work.
        throw new Error(t("Input was rejected; nothing was queued"));
      }
      if (res?.delivery === "steered") {
        dispatch({ type: "pending-steer", text });
        dispatch({
          type: "notice",
          text: t("Will apply after the current step"),
        });
      }
    },
    [client, dispatch],
  );

  const send = useCallback(
    async (text: string, images?: ImageAttachment[], files?: PromptFile[], delivery?: "auto" | "queue" | "steer", displayAs?: string) => {
      if (live.current.readOnly) {
        dispatch({
          type: "notice",
          text: t("This session is read-only (held by another process). Re-open it on the holding daemon to send."),
        });
        throw new Error("session is read-only");
      }
      const id = live.current.sessionId ?? (await newSession());
      if (!id) throw new Error("could not open a session");
      await sendTo(id, text, images, files, delivery, displayAs);
      void refreshSessions();
    },
    [newSession, sendTo, refreshSessions, live.current.sessionId, live.current.readOnly, dispatch],
  );

  const startTask = useCallback(
    async (text: string, mode: AgentMode = "agent", images?: ImageAttachment[], files?: PromptFile[]) => {
      const id = await newSession(mode);
      if (!id) throw new Error("could not open a session");
      await sendTo(id, text, images, files);
      void refreshSessions();
    },
    [newSession, sendTo, refreshSessions],
  );

  const retryLast = useCallback(async () => {
    const id = live.current.sessionId;
    if (!id) return;
    // Prefer resuming the last turn from the breakpoint (no new user bubble).
    // If the server says noop but the UI still ends in an error, do NOT
    // fall back to prompt/send — that duplicates the user message.
    try {
      const res = await client.resumeTurn(id);
      if (res.delivery !== "noop") return;
    } catch {
      dispatch({
        type: "notice",
        text: t("Could not resume the last turn. Try again or send a new message."),
      });
      return;
    }
    if (endsInError(live.current.rows)) {
      dispatch({
        type: "notice",
        text: t("Resume was unavailable for this error. Send a new message if you want to continue."),
      });
      return;
    }
    const text = lastUserPrompt(live.current.rows);
    if (!text) return;
    await sendTo(id, text);
  }, [client, sendTo, live.current.sessionId, live.current.rows, dispatch]);

  const cancel = useCallback(async () => {
    const id = live.current.sessionId;
    if (id) await client.cancel(id).catch(() => {});
  }, [client, live.current.sessionId]);

  const setMode = useCallback(
    async (mode: AgentMode) => {
      const id = live.current.sessionId;
      // Before a session exists the choice applies to the next one.
      saveDefaultAgentMode(mode);
      dispatch({ type: "agent-mode", mode });
      if (!id) return;
      try {
        await client.setMode(id, mode);
      } catch (err) {
        dispatch({ type: "notice", text: describeError(err) });
      }
    },
    [client, live.current.sessionId, dispatch],
  );

  return { sendTo, send, startTask, retryLast, cancel, setMode };
}

function useSessionMiscActions(foundation: CodepilotFoundation, runtime: CodepilotRuntime) {
  const { client, live, dispatch, refreshSessions } = foundation;
  const { applyPreferredModel } = runtime;

  const notify = useCallback((text?: string) => dispatch({ type: "notice", text }), [dispatch]);

  const closeSession = useCallback(() => {
    const cwd = live.current.cwd;
    live.current = {
      ...live.current,
      sessionId: undefined,
      model: undefined,
      providerId: undefined,
    };
    dispatch({ type: "session-closed" });
    // Keep the picker on last-used model (host "new" / close must not blank it).
    if (cwd) void applyPreferredModel(cwd);
  }, [applyPreferredModel, live.current.cwd, live.current, live, dispatch]);

  const pinSession = useCallback(
    async (id: string, pinned: boolean) => {
      await client.pinSession(id, pinned);
      await refreshSessions();
    },
    [client, refreshSessions],
  );

  const archiveSession = useCallback(
    async (id: string, archived: boolean) => {
      await client.archiveSession(id, archived);
      await refreshSessions();
    },
    [client, refreshSessions],
  );

  return { notify, closeSession, pinSession, archiveSession };
}

export function useCodepilotActions(foundation: CodepilotFoundation, runtime: CodepilotRuntime) {
  const lifecycle = useSessionLifecycleActions(foundation, runtime);
  const fileActions = useSessionFileActions(foundation, runtime);
  const messaging = useSessionMessagingActions(foundation, lifecycle.newSession);
  const misc = useSessionMiscActions(foundation, runtime);

  return {
    newSession: lifecycle.newSession,
    resumeSession: lifecycle.resumeSession,
    forkSession: lifecycle.forkSession,
    forkAtUserMessage: lifecycle.forkAtUserMessage,
    searchSessions: lifecycle.searchSessions,
    undoFileEdit: fileActions.undoFileEdit,
    redoFileEdit: fileActions.redoFileEdit,
    getBranchTree: fileActions.getBranchTree,
    branchTo: fileActions.branchTo,
    send: messaging.send,
    startTask: messaging.startTask,
    retryLast: messaging.retryLast,
    cancel: messaging.cancel,
    setMode: messaging.setMode,
    notify: misc.notify,
    closeSession: misc.closeSession,
    pinSession: misc.pinSession,
    archiveSession: misc.archiveSession,
  };
}

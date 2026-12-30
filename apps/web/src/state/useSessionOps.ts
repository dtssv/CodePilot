/**
 * Session operations: workspace management (open/seed/change/close + endpoint
 * sync), model/endpoint selection with reasoning effort, and the follow-up
 * queue actions. Shared refs (`live`, `lastWs`) pass by object identity.
 */
import type { PermissionResolution, QuestionAnswers, ReasoningEffort } from "@codepilot/core";
import { useCallback } from "react";
import { t } from "../i18n.js";
import {
  addWorkspace,
  loadDefaultReasoningEffort,
  loadPrefs,
  loadReasoningEffort,
  loadReasoningEffortChoice,
  matchPreferredEndpoint,
  removeWorkspace,
  replaceWorkspaces,
  saveDefaultReasoningEffort,
  saveEndpointPref,
  savePrefs,
  saveReasoningEffort,
} from "../prefs.js";
import type { CodepilotClient } from "../protocol/client.js";
import { describeError } from "../protocol/client.js";
import { type ReasoningEffortChoice, reasoningEffortFromChoice } from "../reasoningEffort.js";
import type { Action, AppState } from "./reducer.js";

export type SessionOpsParams = {
  client: CodepilotClient;
  live: { current: AppState };
  lastWs: { current: import("./useCodepilot.js").WsTarget | null };
  dispatch: (action: Action) => void;
  setWorkspaces: (ws: string[]) => void;
  refreshSessions: () => Promise<void>;
};

function useWorkspaceOps({ client, live, lastWs, dispatch, setWorkspaces, refreshSessions }: SessionOpsParams) {
  const applyPreferredModel = useCallback(
    async (cwd: string) => {
      try {
        const snap = await client.getConfig(cwd);
        // Match prefs against every selectable row (chat + small). Do NOT fall
        // back to the first chat model — inventing a pick would paint a model
        // the user never chose. newSession pins whatever we show here.
        const all = snap.selectableModels.map((m) => ({
          providerId: m.providerId,
          model: m.model,
        }));
        const matched = matchPreferredEndpoint(cwd, all);
        if (!matched) return;
        saveEndpointPref(cwd, matched);
        dispatch({
          type: "endpoint",
          model: matched.model,
          providerId: matched.providerId,
        });
        live.current = {
          ...live.current,
          model: matched.model,
          providerId: matched.providerId,
        };
      } catch {
        /* optional */
      }
    },
    [client, live.current, dispatch, live],
  );

  const openWorkspace = useCallback(
    async (raw: string, opts?: { holdTranscript?: boolean }) => {
      const cwd = raw.trim().replace(/\/+$/, "") || raw.trim();
      if (!cwd) return;
      try {
        await client.setActiveCwd(cwd);
        const ws = addWorkspace(cwd);
        setWorkspaces(ws);
        if (lastWs.current) {
          lastWs.current = { ...lastWs.current, cwd };
          savePrefs({
            url: lastWs.current.url,
            token: lastWs.current.token,
            cwd,
            workspaces: ws,
          });
        }
        const hold = opts?.holdTranscript === true;
        // A plain workspace open leaves the previous transcript. Cross-cwd
        // resume keeps the current paint until the new session history arrives.
        if (!hold && (live.current.cwd !== cwd || live.current.sessionId)) {
          dispatch({ type: "session-closed" });
        }
        dispatch({ type: "set-cwd", cwd });
        live.current = {
          ...live.current,
          cwd,
          ...(hold
            ? {}
            : {
                sessionId: undefined,
                model: undefined,
                providerId: undefined,
              }),
        };
        if (hold) void refreshSessions();
        else await refreshSessions();
        if (!hold) await applyPreferredModel(cwd);
      } catch (err) {
        dispatch({ type: "notice", text: describeError(err) });
      }
    },
    [client, refreshSessions, applyPreferredModel, setWorkspaces, lastWs.current, lastWs, live.current, dispatch, live],
  );

  const seedWorkspaces = useCallback(
    (cwds: string[], opts?: { replace?: boolean }) => {
      // Replace mode (remote phone): the displayed set becomes EXACTLY the
      // grant-authorized cwds, purging any localStorage-cached workspaces from a
      // prior local session — otherwise a phone paired for 2 workspaces would
      // still see every workspace this browser profile had open before.
      if (opts?.replace) {
        setWorkspaces(replaceWorkspaces(cwds));
        return;
      }
      let next = loadPrefs().workspaces;
      for (const raw of cwds) {
        const cwd = raw.trim().replace(/\/+$/, "") || raw.trim();
        if (cwd) next = addWorkspace(cwd);
      }
      setWorkspaces(next);
    },
    [setWorkspaces],
  );

  const changeCwd = useCallback(
    async (cwd: string) => {
      await openWorkspace(cwd);
    },
    [openWorkspace],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: hook reads refs/latest closures and uses trigger-only dependencies intentionally
  const closeWorkspace = useCallback(
    async (cwd: string) => {
      const next = removeWorkspace(cwd);
      setWorkspaces(next);
      if (live.current.cwd === cwd) {
        const fallback = next[0];
        if (fallback) await openWorkspace(fallback);
        else {
          dispatch({ type: "session-closed" });
          dispatch({ type: "set-cwd", cwd: "" });
          live.current = { ...live.current, cwd: "", sessionId: undefined };
          if (lastWs.current) {
            lastWs.current = { ...lastWs.current, cwd: "" };
            savePrefs({
              url: lastWs.current.url,
              token: lastWs.current.token,
              cwd: "",
              workspaces: next,
            });
          }
        }
      }
    },
    [openWorkspace],
  );

  return {
    applyPreferredModel,
    openWorkspace,
    seedWorkspaces,
    changeCwd,
    closeWorkspace,
  };
}

function useModelOps({ client, live, dispatch }: SessionOpsParams) {
  // biome-ignore lint/correctness/useExhaustiveDependencies: reads the live session refs through the latest closure
  const syncEndpoint = useCallback(
    async (sessionId: string) => {
      try {
        const ep = await client.getEndpoint(sessionId);
        const providerId = ep.providerId ?? live.current.providerId ?? "_active";
        dispatch({ type: "endpoint", model: ep.model, providerId });
        live.current = { ...live.current, model: ep.model, providerId };
        if (live.current.cwd && ep.model) {
          saveEndpointPref(live.current.cwd, { model: ep.model, providerId });
        }
      } catch {
        /* endpoint optional on older servers */
      }
    },
    [client],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: hook reads refs/latest closures and uses trigger-only dependencies intentionally
  const setModel = useCallback(
    async (model: string, providerId?: string, reasoningEffort?: ReasoningEffort | null) => {
      const pref = {
        model,
        providerId: providerId ?? live.current.providerId ?? "_active",
      };
      const effort = reasoningEffort !== undefined ? reasoningEffort : loadReasoningEffort(model, pref.providerId);
      // Remember for this cwd (and as last-used). newSession pins whatever is
      // in live.current.model so the picker display and the new chat match.
      // Intensity is resolved here (override → global default) but never
      // persisted: the intensity chip owns that choice, so switching models
      // must not silently pin an effort level.
      saveEndpointPref(live.current.cwd || undefined, pref);
      dispatch({ type: "endpoint", model, providerId: pref.providerId });
      live.current = { ...live.current, model, providerId: pref.providerId };

      const id = live.current.sessionId;
      if (!id) return; // no live session yet — applied on next newSession / send
      try {
        const result = await client.setModel(id, model, providerId, effort === undefined ? null : effort);
        dispatch({
          type: "endpoint",
          model: result.model,
          providerId: result.providerId ?? pref.providerId,
        });
        live.current = {
          ...live.current,
          model: result.model,
          providerId: result.providerId ?? pref.providerId,
        };
        if (live.current.cwd) {
          saveEndpointPref(live.current.cwd, {
            model: result.model,
            providerId: result.providerId ?? pref.providerId,
          });
        }
      } catch (err) {
        dispatch({ type: "notice", text: describeError(err) });
        throw err;
      }
    },
    [client],
  );

  // Intensity-only change: the model stays exactly as it is.
  const setModelReasoningEffort = useCallback(
    async (choice: ReasoningEffortChoice | undefined) => {
      const model = live.current.model;
      if (!model) return;
      const providerId = live.current.providerId;
      saveReasoningEffort(model, providerId, choice);

      const id = live.current.sessionId;
      if (!id) return; // applied on the next send / newSession
      // Dropping the override means "follow the default", so push the default
      // itself rather than clearing the session back to the provider default.
      const pending = choice === undefined ? loadDefaultReasoningEffort() : reasoningEffortFromChoice(choice);
      try {
        await client.setReasoningEffort(id, pending ?? null);
      } catch (err) {
        dispatch({ type: "notice", text: describeError(err) });
        throw err;
      }
    },
    [client, live.current.sessionId, live.current.providerId, live.current.model, dispatch],
  );

  // Global default: every model without its own override follows it, including
  // the one on screen right now.
  const setDefaultReasoningEffort = useCallback(
    async (effort: ReasoningEffort | undefined) => {
      saveDefaultReasoningEffort(effort);

      const model = live.current.model;
      const id = live.current.sessionId;
      if (!model || !id) return;
      if (loadReasoningEffortChoice(model, live.current.providerId) !== undefined) return;
      try {
        await client.setReasoningEffort(id, effort ?? null);
      } catch (err) {
        dispatch({ type: "notice", text: describeError(err) });
        throw err;
      }
    },
    [client, live.current.sessionId, live.current.providerId, live.current.model, dispatch],
  );

  return {
    syncEndpoint,
    setModel,
    setModelReasoningEffort,
    setDefaultReasoningEffort,
  };
}

function useFollowUpOps({ client, live, dispatch }: SessionOpsParams) {
  const removeFollowUp = useCallback(
    async (followUpId: string) => {
      const id = live.current.sessionId;
      if (!id) return;
      await client.removeFollowUp(id, followUpId).catch(() => {});
    },
    [client, live.current.sessionId],
  );

  const updateFollowUp = useCallback(
    async (followUpId: string, text: string) => {
      const id = live.current.sessionId;
      if (!id) return;
      await client.updateFollowUp(id, followUpId, text).catch((err) => {
        dispatch({ type: "notice", text: describeError(err) });
      });
    },
    [client, live.current.sessionId, dispatch],
  );

  const sendFollowUpNow = useCallback(
    async (followUpId: string) => {
      const id = live.current.sessionId;
      if (!id) return;
      try {
        const res = await client.sendFollowUpNow(id, followUpId);
        if (res?.delivery === "steered" || res?.delivery === "started") {
          dispatch({
            type: "notice",
            text: t("Will apply after the current step"),
          });
        } else if (res?.delivery === "queued") {
          dispatch({
            type: "notice",
            text: t("Could not prepare it now; kept in the queue"),
          });
        } else if (res?.delivery === "rejected") {
          dispatch({ type: "notice", text: t("Queued message was rejected") });
        } else {
          dispatch({
            type: "notice",
            text: t("Could not send queued message (already gone?)"),
          });
        }
      } catch (err) {
        dispatch({ type: "notice", text: describeError(err) });
        throw err;
      }
    },
    [client, live.current.sessionId, dispatch],
  );

  const decidePermission = useCallback(
    async (resolution: PermissionResolution, requestId?: string) => {
      const req = requestId ? live.current.pending?.permissions.find((p) => p.requestId === requestId) : live.current.permission;
      if (!req) return;
      dispatch({ type: "permission-resolved", requestId: req.requestId });
      try {
        // Split a decline-with-feedback object into decision + message.
        // `{ decision: "abort" }` carries no feedback.
        const decision = typeof resolution === "string" ? resolution : resolution.decision;
        const feedback = typeof resolution === "string" || resolution.decision === "abort" ? undefined : resolution.feedback;
        await client.respondPermission(req.requestId, decision, feedback);
      } catch (err) {
        const message = describeError(err);
        // Another client / an Always grant already settled this prompt; the
        // optimistic removal was correct, so don't surface a stale error.
        if (!/no pending permission request/i.test(message)) dispatch({ type: "notice", text: message });
      }
    },
    [client, live.current.permission, live.current.pending?.permissions.find, dispatch],
  );

  const answerQuestion = useCallback(
    async (answers: QuestionAnswers) => {
      const req = live.current.question;
      if (!req) return;
      dispatch({ type: "question-resolved" });
      try {
        await client.respondQuestion(req.requestId, answers);
      } catch (err) {
        const message = describeError(err);
        if (!/no pending (?:permission|question) request|unknown session/i.test(message)) dispatch({ type: "notice", text: message });
      }
    },
    [client, live.current.question, dispatch],
  );

  return {
    removeFollowUp,
    updateFollowUp,
    sendFollowUpNow,
    decidePermission,
    answerQuestion,
  };
}

export function useSessionOps(params: SessionOpsParams) {
  const workspaceOps = useWorkspaceOps(params);
  const modelOps = useModelOps(params);
  const followUpOps = useFollowUpOps(params);

  return {
    applyPreferredModel: workspaceOps.applyPreferredModel,
    openWorkspace: workspaceOps.openWorkspace,
    seedWorkspaces: workspaceOps.seedWorkspaces,
    changeCwd: workspaceOps.changeCwd,
    closeWorkspace: workspaceOps.closeWorkspace,
    syncEndpoint: modelOps.syncEndpoint,
    setModel: modelOps.setModel,
    setModelReasoningEffort: modelOps.setModelReasoningEffort,
    setDefaultReasoningEffort: modelOps.setDefaultReasoningEffort,
    decidePermission: followUpOps.decidePermission,
    answerQuestion: followUpOps.answerQuestion,
    removeFollowUp: followUpOps.removeFollowUp,
    updateFollowUp: followUpOps.updateFollowUp,
    sendFollowUpNow: followUpOps.sendFollowUpNow,
  };
}

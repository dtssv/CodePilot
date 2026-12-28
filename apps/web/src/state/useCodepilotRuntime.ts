// Runtime side of useCodepilot: connection hooks, resume/history plumbing, and
// the open-resumed-session redirect handler. Hook order matches the original
// inline sequence so re-renders observe the same scheduling.

import type { MutableRefObject } from "react";
import { useCallback, useRef } from "react";
import type { Event, UsageInfo } from "@codepilot/core";
import type { TouchedFile } from "@codepilot/filechange/touchedFiles.js";
import { resumeNoticeCopy } from "@codepilot/ui-kit";
import { addWorkspace, loadPermissionMode, loadPrefs, savePrefs } from "../prefs.js";
import { bridgeOpener, type HostBridge } from "../protocol/bridge.js";
import { describeError, parseServeUrl, sessionLockedOwner } from "../protocol/client.js";
import { sandboxStatusWarning } from "../sandboxStatus.js";
import { useSessionOps } from "./useSessionOps.js";
import type { CodepilotBridge, CodepilotFoundation } from "./useCodepilotFoundation.js";
import type { WsTarget } from "./useCodepilot.js";

export type OpenResumeOpts = { redirected: boolean; noticeOnOk?: string };

export interface ResumeResult {
  sessionId: string;
  events: Event[];
  historyTruncated?: boolean;
  historyBefore?: number;
  readOnly?: boolean;
  usageTotal?: UsageInfo;
  filesTouched?: TouchedFile[];
}

interface CodepilotConnection {
  connect: (target: WsTarget) => Promise<void>;
  warnSandboxStatus: (sessionId: string, preserveNotice?: string) => Promise<void>;
}

interface CodepilotHistory {
  applyResumeResult: (res: ResumeResult, notice?: string) => void;
  loadOlderHistory: () => Promise<void>;
}

interface CodepilotHostConnection {
  connectHost: (bridge: HostBridge, cwd: string, clientName: string) => Promise<void>;
  disconnect: () => Promise<void>;
}

type SessionOps = ReturnType<typeof useSessionOps>;

export type CodepilotRuntime = SessionOps & {
  connect: (target: WsTarget) => Promise<void>;
  connectHost: (bridge: HostBridge, cwd: string, clientName: string) => Promise<void>;
  disconnect: () => Promise<void>;
  loadOlderHistory: () => Promise<void>;
  applyResumeResult: (res: ResumeResult, notice?: string) => void;
  warnSandboxStatus: (sessionId: string, preserveNotice?: string) => Promise<void>;
  openResumedSessionRef: MutableRefObject<(id: string, opts: OpenResumeOpts) => Promise<void>>;
};

function normalizeWsUrl(url: string): string {
  try {
    const u = new URL(url);
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return url.replace(/\/$/, "");
  }
}

function useCodepilotConnection(foundation: CodepilotFoundation): CodepilotConnection {
  const { client, live, lastWs, dispatch, setWorkspaces, refreshSessions } = foundation;

  const connect = useCallback(
    async ({ url, token, cwd }: WsTarget) => {
      // Accept a pasted `ws://…?token=…` line in the URL field.
      const parsed = parseServeUrl(url);
      const effectiveToken = parsed.token ?? token;
      const effectiveCwd = (cwd ?? "").trim();
      dispatch({ type: "connecting" });
      try {
        const init = await client.connect({
          url: parsed.url,
          token: effectiveToken || undefined,
          cwd: effectiveCwd || undefined,
          permissionMode: loadPermissionMode(),
          // Desktop can read the live daemon record, so a restart that minted a
          // fresh token recovers on its own. A plain browser has no such host
          // API and keeps the current endpoint.
          rediscover: window.codepilotDesktop?.getDaemonEndpoint ? () => window.codepilotDesktop!.getDaemonEndpoint!() : undefined,
        });
        lastWs.current = {
          url: parsed.url,
          token: effectiveToken,
          cwd: effectiveCwd,
        };
        dispatch({
          type: "connected",
          cwd: effectiveCwd,
          modes: init.capabilities.modes,
        });
        const ws = effectiveCwd ? addWorkspace(effectiveCwd) : loadPrefs().workspaces;
        setWorkspaces(ws);
        savePrefs({
          url: parsed.url,
          token: effectiveToken,
          cwd: effectiveCwd,
          workspaces: ws,
        });
        await refreshSessions();
      } catch (err) {
        dispatch({ type: "disconnected", error: describeError(err) });
      }
    },
    [client, refreshSessions, lastWs, setWorkspaces, dispatch],
  );

  const sandboxNoticeAttempts = useRef(new Set<string>());
  const warnSandboxStatus = useCallback(
    async (sessionId: string, preserveNotice?: string) => {
      if (sandboxNoticeAttempts.current.has(sessionId)) return;
      sandboxNoticeAttempts.current.add(sessionId);
      try {
        const res = await client.getSandboxStatus(sessionId);
        const warning = sandboxStatusWarning(res.sandbox);
        if (warning && live.current.sessionId === sessionId) {
          dispatch({
            type: "notice",
            text: [preserveNotice, warning].filter(Boolean).join("\n"),
          });
        }
      } catch {
        /* sandbox status is informational */
      }
    },
    [client, live.current.sessionId, dispatch],
  );

  return { connect, warnSandboxStatus };
}

function useCodepilotHistory(
  foundation: CodepilotFoundation,
  warnSandboxStatus: (sessionId: string, preserveNotice?: string) => Promise<void>,
): CodepilotHistory {
  const { client, live, dispatch } = foundation;
  const historyInflight = useRef<{ sessionId: string; before: number } | null>(null);

  async function backfillHistory(sessionId: string, before: number): Promise<void> {
    // Fetch the entire older prefix in one request and commit it once. Page-
    // by-page prepends re-rendered the transcript repeatedly while the user
    // was reading, producing visible layout churn on switch. A different
    // session's in-flight backfill must not block the newly opened one.
    if (historyInflight.current?.sessionId === sessionId) return;
    const inflight = { sessionId, before };
    historyInflight.current = inflight;
    try {
      // `limit: 0` means "full prefix" for session/history (see
      // sliceHistoryBefore), so the whole older transcript arrives atomically.
      const chunk = await client.sessionHistory(sessionId, before, 0);
      if (live.current.sessionId !== sessionId) return;
      if (live.current.historyBefore !== before) return;
      const nextBefore = chunk.historyTruncated ? chunk.historyBefore : undefined;
      live.current = { ...live.current, historyBefore: nextBefore };
      if (chunk.events.length === 0) return;
      dispatch({
        type: "history-prepend",
        events: chunk.events,
        historyTruncated: chunk.historyTruncated,
        historyBefore: chunk.historyBefore,
      });
    } catch {
      dispatch({
        type: "notice",
        text: "Failed to load older history. Scroll up to retry.",
      });
    } finally {
      if (historyInflight.current === inflight) historyInflight.current = null;
    }
  }

  /** Apply a resume result, then backfill older history in the background. */
  function applyResumeResult(res: ResumeResult, notice?: string): void {
    const historyBefore = res.historyTruncated && res.historyBefore !== undefined ? res.historyBefore : undefined;
    // Patch live BEFORE dispatch/backfill: React has not re-rendered yet, so
    // `live.current = state` still points at the previous session — without
    // this, backfill sees a sessionId mismatch and exits on the first line.
    live.current = {
      ...live.current,
      sessionId: res.sessionId,
      historyBefore,
      readOnly: res.readOnly === true,
    };
    dispatch({
      type: "session-opened",
      sessionId: res.sessionId,
      agentMode: live.current.agentMode,
      history: res.events,
      ...(historyBefore !== undefined ? { historyBefore } : {}),
      ...(res.readOnly ? { readOnly: true } : {}),
      ...(res.usageTotal !== undefined ? { usageTotal: res.usageTotal } : {}),
      ...(res.filesTouched !== undefined ? { filesTouched: res.filesTouched } : {}),
    });
    if (notice) dispatch({ type: "notice", text: notice });
    void warnSandboxStatus(res.sessionId, notice);
    if (historyBefore !== undefined) {
      void backfillHistory(res.sessionId, historyBefore);
    }
    // Plugin-UI panels never replay from history (transient by design), so a
    // fresh open seeds from the host's frame mirror. Fail-soft: a session
    // without any UI-capable plugin answers with an empty mirror anyway.
    void client
      .sessionPluginUiState(res.sessionId)
      .then((frames) => {
        if (live.current.sessionId !== res.sessionId) return;
        if (frames.length === 0) return;
        dispatch({ type: "plugin-ui-state", frames });
      })
      .catch(() => {});
  }

  const loadOlderHistory = useCallback(async (): Promise<void> => {
    const sessionId = live.current.sessionId;
    const before = live.current.historyBefore;
    if (!sessionId || before === undefined || historyInflight.current?.sessionId === sessionId) return;
    const inflight = { sessionId, before };
    historyInflight.current = inflight;
    try {
      const chunk = await client.sessionHistory(sessionId, before);
      if (live.current.sessionId !== sessionId) return;
      if (live.current.historyBefore !== before) return;
      const nextBefore = chunk.historyTruncated ? chunk.historyBefore : undefined;
      live.current = { ...live.current, historyBefore: nextBefore };
      dispatch({
        type: "history-prepend",
        events: chunk.events,
        historyTruncated: chunk.historyTruncated,
        historyBefore: chunk.historyBefore,
      });
    } catch {
      dispatch({
        type: "notice",
        text: "Failed to load older history. Scroll up to retry.",
      });
    } finally {
      if (historyInflight.current === inflight) historyInflight.current = null;
    }
  }, [client, live, dispatch]);

  return { applyResumeResult, loadOlderHistory };
}

function useCodepilotHostConnection(foundation: CodepilotFoundation): CodepilotHostConnection {
  const { client, dispatch, setWorkspaces, refreshSessions } = foundation;

  const connectHost = useCallback(
    async (bridge: HostBridge, cwd: string, clientName: string) => {
      dispatch({ type: "connecting" });
      try {
        const effectiveCwd = cwd.trim();
        const init = await client.connectTransport(bridgeOpener(bridge), {
          cwd: effectiveCwd || undefined,
          clientName,
        });
        dispatch({
          type: "connected",
          cwd: effectiveCwd,
          modes: init.capabilities.modes,
        });
        if (effectiveCwd) {
          const ws = addWorkspace(effectiveCwd);
          setWorkspaces(ws);
        }
        await refreshSessions();
      } catch (err) {
        dispatch({ type: "disconnected", error: describeError(err) });
      }
    },
    [client, refreshSessions, setWorkspaces, dispatch],
  );

  const disconnect = useCallback(async () => {
    await client.disconnect();
    dispatch({ type: "disconnected" });
  }, [client, dispatch]);

  return { connectHost, disconnect };
}

export function useCodepilotRuntime(foundation: CodepilotFoundation, bridge: CodepilotBridge): CodepilotRuntime {
  const { client, live, lastWs, dispatch, setWorkspaces, refreshSessions } = foundation;

  const openResumedSessionRef = useRef<(id: string, opts: OpenResumeOpts) => Promise<void>>(async () => undefined);
  const ops = useSessionOps({
    client,
    live,
    lastWs,
    dispatch,
    setWorkspaces,
    refreshSessions,
  });
  const connection = useCodepilotConnection(foundation);
  const history = useCodepilotHistory(foundation, connection.warnSandboxStatus);
  const host = useCodepilotHostConnection(foundation);

  async function resumeCurrent(): Promise<void> {
    const id = live.current.sessionId;
    if (id) {
      try {
        const prev = client.eventCursor(id);
        const res = await client.resumeSession(id);
        if (prev && res.instanceId === prev.instanceId) {
          const since = await client.sessionEventsSince(id, prev.seq, prev.instanceId);
          if (!since.reset) {
            for (const row of since.events) {
              dispatch({ type: "events", events: [row.event] });
            }
          } else {
            history.applyResumeResult(res, resumeNoticeCopy({ kind: "reconnect" }));
          }
        } else {
          history.applyResumeResult(res, resumeNoticeCopy({ kind: "reconnect" }));
        }
        void ops.syncEndpoint(id);
      } catch (err) {
        dispatch({
          type: "session-opened",
          sessionId: "",
          agentMode: live.current.agentMode,
        });
        dispatch({ type: "notice", text: describeError(err) });
      }
    }
    try {
      dispatch({ type: "sessions", sessions: await client.listSessions() });
    } catch {
      /* listed on demand */
    }
  }
  bridge.resumeCurrent = () => {
    void resumeCurrent();
  };

  openResumedSessionRef.current = async (id, opts) => {
    try {
      const res = await client.resumeSession(id);
      history.applyResumeResult(res, opts.noticeOnOk);
      void ops.syncEndpoint(id);
    } catch (err) {
      const owner = sessionLockedOwner(err);
      if (!owner) throw err;

      if (!opts.redirected && owner.url) {
        const target = lastWs.current;
        const sameUrl = target && normalizeWsUrl(target.url) === normalizeWsUrl(owner.url) && (target.token || "") === (owner.token || "");
        if (!sameUrl) {
          dispatch({
            type: "notice",
            text: `Session is live on another CodePilot (pid ${owner.pid}) — switching…`,
          });
          const cwd = target?.cwd ?? live.current.cwd;
          await connection.connect({
            url: owner.url,
            token: owner.token ?? "",
            cwd: cwd || undefined,
          });
          await openResumedSessionRef.current(id, {
            redirected: true,
            noticeOnOk: `Attached to live session (pid ${owner.pid})`,
          });
          return;
        }
      }

      const res = await client.resumeSession(id, { readOnly: true });
      history.applyResumeResult(res, `Read-only: session is held by pid ${owner.pid}. Close that client to edit, or open it on the holding daemon.`);
      void ops.syncEndpoint(id);
    }
  };

  return {
    ...ops,
    connect: connection.connect,
    connectHost: host.connectHost,
    disconnect: host.disconnect,
    loadOlderHistory: history.loadOlderHistory,
    applyResumeResult: history.applyResumeResult,
    warnSandboxStatus: connection.warnSandboxStatus,
    openResumedSessionRef,
  };
}

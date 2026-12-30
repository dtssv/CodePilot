// Runtime side of useCodepilot: connection hooks, resume/history plumbing, and
// the open-resumed-session redirect handler. Hook order matches the original
// inline sequence so re-renders observe the same scheduling.

import type { MutableRefObject } from "react";
import { useCallback, useEffect, useRef } from "react";
import type { Event, UsageInfo } from "@codepilot/core";
import type { TouchedFile } from "@codepilot/filechange/touchedFiles.js";
import { resumeNoticeCopy } from "@codepilot/ui-kit";
import { addWorkspace, loadPermissionMode, loadPrefs, savePrefs } from "../prefs.js";
import { t } from "../i18n.js";
import { bridgeOpener, type HostBridge } from "../protocol/bridge.js";
import { describeError, parseServeUrl, sessionLockedOwner } from "../protocol/client.js";
import { sandboxSessionWarning } from "../sandboxStatus.js";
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
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryAttempt = useRef(0);
  const connectRef = useRef<(target: WsTarget) => Promise<void>>(async () => {});

  const clearRetryTimer = useCallback(() => {
    if (retryTimer.current === null) return;
    clearTimeout(retryTimer.current);
    retryTimer.current = null;
  }, []);
  useEffect(() => clearRetryTimer, [clearRetryTimer]);

  const connect = useCallback(
    async (target: WsTarget) => {
      clearRetryTimer();
      // Accept a pasted `ws://…?token=…` line in the URL field.
      const parsed = parseServeUrl(target.url);
      const effectiveToken = parsed.token ?? target.token;
      const effectiveCwd = (target.cwd ?? "").trim();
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
        retryAttempt.current = 0;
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
        // Desktop auto-bootstrap runs before a daemon can be (re)started by
        // the host; keep retrying with the host's fresh endpoint instead of
        // stranding the shell in a permanently disabled state.
        if (typeof window !== "undefined" && window.codepilotDesktop?.getDaemonEndpoint) {
          retryAttempt.current += 1;
          const attempt = retryAttempt.current;
          const delayMs = Math.min(1000 * 2 ** Math.min(attempt - 1, 4), 15_000);
          dispatch({ type: "reconnecting", attempt });
          retryTimer.current = setTimeout(() => {
            retryTimer.current = null;
            void (async () => {
              let next = target;
              try {
                const endpoint = await window.codepilotDesktop?.getDaemonEndpoint?.();
                if (endpoint?.url) next = { ...target, url: endpoint.url, token: endpoint.token ?? "" };
              } catch {
                /* keep the previous endpoint and retry */
              }
              void connectRef.current(next);
            })();
          }, delayMs);
        }
      }
    },
    [clearRetryTimer, client, refreshSessions, lastWs, setWorkspaces, dispatch],
  );
  connectRef.current = connect;

  const sandboxNoticeAttempts = useRef(new Set<string>());
  const lastSandboxWarning = useRef<string | null>(null);
  const warnSandboxStatus = useCallback(
    async (sessionId: string, preserveNotice?: string) => {
      if (sandboxNoticeAttempts.current.has(sessionId)) return;
      sandboxNoticeAttempts.current.add(sessionId);
      try {
        const res = await client.getSandboxStatus(sessionId);
        const warning = sandboxSessionWarning(res.sandbox);
        if (!warning) {
          lastSandboxWarning.current = null;
          return;
        }
        // A persistent host posture must not re-toast on every session; only
        // a changed warning is surfaced again.
        if (warning === lastSandboxWarning.current) return;
        if (live.current.sessionId === sessionId) {
          lastSandboxWarning.current = warning;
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
  const backfillGeneration = useRef(0);
  const backfillingSession = useRef<string | null>(null);

  /** Apply a resume result. The server's recent tail paints immediately.
   * Older history is fetched in the background without touching React state
   * page by page, then committed as one atomic prepend so the visible latest
   * page stays fixed; if the fetch fails, upward-scroll paging remains the
   * fallback. */
  function applyResumeResult(res: ResumeResult, notice?: string): void {
    const historyBefore = res.historyTruncated && res.historyBefore !== undefined ? res.historyBefore : undefined;
    backfillGeneration.current += 1;
    backfillingSession.current = null;
    historyInflight.current = null;
    // Patch live BEFORE dispatch: React has not re-rendered yet, so
    // `live.current = state` still points at the previous session — without
    // this, lazy history paging sees a sessionId mismatch and exits early.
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
      startBackgroundBackfill(res.sessionId, historyBefore);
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

  /** Fetch every older page in the background into a local buffer. React
   * state is untouched until the entire prefix is ready, then one prepend
   * commit lands while the viewport stays anchored to the current latest
   * page. No per-page re-renders, no visible scroll churn. */
  async function startBackgroundBackfill(sessionId: string, before: number): Promise<void> {
    if (backfillingSession.current === sessionId) return;
    const generation = backfillGeneration.current;
    backfillingSession.current = sessionId;
    const chunks: Event[][] = [];
    let cursor: number | undefined = before;
    let scheduled = false;
    try {
      while (cursor !== undefined) {
        if (live.current.sessionId !== sessionId || backfillGeneration.current !== generation) return;
        const chunk = await client.sessionHistory(sessionId, cursor);
        if (live.current.sessionId !== sessionId || backfillGeneration.current !== generation) return;
        if (chunk.events.length > 0) chunks.push(chunk.events);
        const next = chunk.historyTruncated ? chunk.historyBefore : undefined;
        if (next === undefined || next >= cursor) {
          cursor = undefined;
          break;
        }
        cursor = next;
        // Yield between pages so a very large history never monopolizes the
        // socket/event loop while the visible page stays interactive.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      if (chunks.length === 0) {
        if (backfillingSession.current === sessionId) backfillingSession.current = null;
        return;
      }
      const events = chunks.reverse().flat();
      const commit = (): void => {
        if (backfillingSession.current === sessionId) backfillingSession.current = null;
        if (live.current.sessionId !== sessionId || backfillGeneration.current !== generation) return;
        live.current = { ...live.current, historyBefore: undefined };
        dispatch({
          type: "history-prepend",
          sessionId,
          events,
          historyTruncated: false,
        });
      };
      scheduled = true;
      const idle = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number }).requestIdleCallback;
      if (typeof idle === "function") idle(commit, { timeout: 250 });
      else setTimeout(commit, 0);
    } catch {
      // Keep the server cursor in state; upward-scroll `loadOlderHistory`
      // remains the retry path and no error flash is shown during restore.
    } finally {
      if (!scheduled && backfillGeneration.current === generation && backfillingSession.current === sessionId) {
        backfillingSession.current = null;
      }
    }
  }

  const loadOlderHistory = useCallback(async (): Promise<void> => {
    const sessionId = live.current.sessionId;
    const before = live.current.historyBefore;
    if (!sessionId || before === undefined || historyInflight.current?.sessionId === sessionId) return;
    if (backfillingSession.current === sessionId) return;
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
        sessionId,
        events: chunk.events,
        historyTruncated: chunk.historyTruncated,
        historyBefore: chunk.historyBefore,
      });
    } catch {
      if (live.current.sessionId !== sessionId || live.current.historyBefore !== before) return;
      dispatch({
        type: "notice",
        text: t("Failed to load older history. Scroll up to retry."),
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
      const capture = client.captureLiveSeqs(id);
      try {
        const prev = client.eventCursor(id);
        const res = await client.resumeSession(id);
        if (prev && res.instanceId === prev.instanceId) {
          const since = await client.sessionEventsSince(id, prev.seq, prev.instanceId);
          if (!since.reset) {
            const missed = since.events.filter((row) => !capture.seqs.has(row.seq)).map((row) => row.event);
            if (missed.length > 0) dispatch({ type: "events", events: missed });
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
      } finally {
        capture.dispose();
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
            text: t("Session is live on another CodePilot (pid {pid}) — switching…").replaceAll("{pid}", String(owner.pid)),
          });
          const cwd = target?.cwd ?? live.current.cwd;
          await connection.connect({
            url: owner.url,
            token: owner.token ?? "",
            cwd: cwd || undefined,
          });
          await openResumedSessionRef.current(id, {
            redirected: true,
            noticeOnOk: t("Attached to live session (pid {pid})").replaceAll("{pid}", String(owner.pid)),
          });
          return;
        }
      }

      const res = await client.resumeSession(id, { readOnly: true });
      history.applyResumeResult(
        res,
        t("Read-only: session is held by pid {pid}. Close that client to edit, or open it on the holding daemon.").replaceAll(
          "{pid}",
          String(owner.pid),
        ),
      );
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

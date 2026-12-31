// State ownership and protocol-client setup for useCodepilot. The callback
// bridge lets the client's reconnect handler reach the current resume logic
// without capturing a stale declaration.

import { createEventCoalescer } from "@codepilot/ui-kit";
import type { Dispatch, MutableRefObject } from "react";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { loadDefaultAgentMode, loadPrefs } from "../prefs.js";
import { CodepilotClient, describeError, type PendingPermission, type PendingQuestion } from "../protocol/client.js";
import { eventsForLiveSession, type TaggedEvent } from "./liveEventGuard.js";
import { type Action, type AppState, initialState, reducer } from "./reducer.js";
import type { WsTarget } from "./useCodepilot.js";

export interface CodepilotBridge {
  resumeCurrent: () => void;
}

export interface CodepilotFoundation {
  state: AppState;
  dispatch: Dispatch<Action>;
  workspaces: string[];
  setWorkspaces: (ws: string[]) => void;
  live: MutableRefObject<AppState>;
  lastWs: MutableRefObject<WsTarget | null>;
  refreshSessionsRef: MutableRefObject<() => void>;
  client: CodepilotClient;
  refreshSessions: () => Promise<void>;
}

export function useCodepilotFoundation(bridge: CodepilotBridge): CodepilotFoundation {
  const prefs = useMemo(loadPrefs, []);
  const [state, dispatch] = useReducer(reducer, initialState(prefs.cwd, loadDefaultAgentMode()));
  const [workspaces, setWorkspaces] = useState<string[]>(prefs.workspaces);

  // Mirrors of state the client callbacks need synchronously (a reconnect
  // fires from inside the client, before React re-renders).
  const live = useRef(state);
  live.current = state;
  const lastWs = useRef<WsTarget | null>(null);

  // Lets the client's onEvent handler (created once, before refreshSessions is
  // defined) ask for a sidebar refresh without a stale closure.
  const refreshSessionsRef = useRef<() => void>(() => {});

  const clientRef = useRef<CodepilotClient | null>(null);
  if (clientRef.current === null) {
    // Streaming traffic arrives per token; committing each one to React would
    // multiply render work by the token count for no perceptible benefit. The
    // coalescer flushes sparse events immediately and compresses bursts into
    // one commit per frame. Control callbacks flush first so a permission or
    // disconnect can never overtake the events that preceded it.
    // Events carry their session id through the batching window: the live
    // guard must be re-applied at flush time, since the user may have left the
    // session while events sat in the queue — otherwise a stale batch would
    // paint onto whatever session is now on screen.
    const coalescer = createEventCoalescer<TaggedEvent>((tagged) => {
      const events = eventsForLiveSession(tagged, live.current.sessionId ?? "");
      if (events.length > 0) dispatch({ type: "events", events });
    });
    clientRef.current = new CodepilotClient({
      onEvent: (sessionId, event) => {
        // Only the session currently on screen receives events. When the user
        // leaves a running session (close, or switch workspace), sessionId is
        // cleared — without this guard, the old run's transcript would paint
        // onto the empty / new-workspace view.
        if (!live.current.sessionId || sessionId !== live.current.sessionId) return;
        coalescer.push({ sessionId, event });
        // A new session is a "draft" until its first user message is
        // persisted, so refresh the sidebar once when that message arrives.
        if (event.type === "message" && event.role === "user" && !live.current.sessions.some((s) => s.id === sessionId)) {
          refreshSessionsRef.current();
        }
      },
      onPermission: (req: PendingPermission) => {
        coalescer.flushNow();
        dispatch({ type: "permission", req });
      },
      onQuestion: (req: PendingQuestion) => {
        coalescer.flushNow();
        dispatch({ type: "question", req });
      },
      onPromptResolved: (kind: "permission" | "question", requestId: string) => {
        coalescer.flushNow();
        dispatch({
          type: kind === "permission" ? "permission-resolved" : "question-resolved",
          requestId,
        });
      },
      onClose: (reason) => {
        coalescer.flushNow();
        dispatch({
          type: "disconnected",
          error: reason ?? "connection closed by the server",
        });
      },
      onReconnecting: (attempt) => {
        coalescer.flushNow();
        dispatch({ type: "reconnecting", attempt });
      },
      onReconnected: () => {
        coalescer.flushNow();
        dispatch({ type: "reconnected" });
        bridge.resumeCurrent();
      },
    });
  }
  const client = clientRef.current;

  useEffect(() => () => void client.disconnect(), [client]);

  const refreshSessions = useCallback(async () => {
    try {
      dispatch({ type: "sessions", sessions: await client.listSessions() });
    } catch (err) {
      dispatch({ type: "notice", text: describeError(err) });
    }
  }, [client]);
  // Keep the ref used by onEvent pointed at the latest refreshSessions.
  refreshSessionsRef.current = () => void refreshSessions();

  // Poll cross-session attention/running state so the sidebar and app badge
  // reflect background sessions, not just the active transcript.
  const lastSessionsSigRef = useRef("");
  const lastWaitingSigRef = useRef("");
  useEffect(() => {
    if (state.connection !== "connected") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let tick = 0;
    const isHidden = (): boolean => typeof document !== "undefined" && document.visibilityState !== "visible";
    const schedule = (ms: number): void => {
      if (cancelled) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void poll(), ms);
    };
    const poll = async (): Promise<void> => {
      if (cancelled || running) return;
      running = true;
      const hidden = isHidden();
      try {
        let waitingChanged = false;
        try {
          const waiting = await client.listWaitingSessions();
          if (!cancelled) {
            const sig = JSON.stringify(waiting);
            if (sig !== lastWaitingSigRef.current) {
              lastWaitingSigRef.current = sig;
              waitingChanged = true;
              dispatch({
                type: "waiting",
                waiting: Object.fromEntries(waiting.map((w) => [w.sessionId, w.kinds])),
              });
            }
          }
        } catch {
          /* informational poll */
        }
        // Attention prompts stay fast; the full session list is heavier and
        // refreshes less often (or immediately when attention state changes).
        // A hidden/minimized tab only polls attention slowly and skips the
        // list refresh so background timers do not drive React renders.
        if (waitingChanged || (!hidden && tick % 4 === 0)) {
          try {
            const sessions = await client.listSessions();
            if (!cancelled) {
              const sig = JSON.stringify(sessions);
              if (sig !== lastSessionsSigRef.current) {
                lastSessionsSigRef.current = sig;
                dispatch({ type: "sessions", sessions });
              }
            }
          } catch {
            /* informational poll */
          }
        }
        tick += 1;
      } finally {
        running = false;
        schedule(isHidden() ? 15_000 : 2_500);
      }
    };
    const onVisibility = (): void => {
      if (!isHidden()) schedule(0);
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [client, state.connection]);

  return {
    state,
    dispatch,
    workspaces,
    setWorkspaces,
    live,
    lastWs,
    refreshSessionsRef,
    client,
    refreshSessions,
  };
}

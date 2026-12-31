// App hooks split out of App.tsx: state/history wiring, bridges, theme and
// transcript view state. App composes them; the root component stays lean.

import { reasoningEffortFromChoice } from "@codepilot/config/reasoningEffort.js";
import type { Event } from "@codepilot/core";
import { createEventCoalescer, projectTrustCopy } from "@codepilot/ui-kit";
import { type DOMElement, measureElement, useStdout } from "ink";
import React from "react";
import { tuiConfigRpc } from "../../configRpc.js";
import { tuiEngineRpc } from "../../engineRpc.js";
import { onCapturedStderr } from "../../stderrCapture.js";
import { initialInteraction, interactionReducer } from "../interaction.js";
import { loadReasoningPref } from "../reasoningPref.js";
import { batchEndsIdle, initialState, reducer } from "../state.js";
import type { TuiAction } from "../stateCore.js";
import { mergeMeasurements } from "../TranscriptViewport.js";
import type { SelectOverlayState, TextOverlayState } from "./OverlayHost.js";
import { createTranscriptIndex, type TranscriptIndex } from "./transcriptIndex.js";
import type { AppProps } from "./types.js";
import type { useGoalLoop } from "./useGoalLoop.js";

export function useAppState(props: AppProps) {
  const { session: initialSession, controller: initialController, cwd, model, permissionMode, initialAgentMode } = props;

  // Live session can be swapped by /resume without restarting the TUI.
  const [session, setSession] = React.useState(initialSession);
  // The backend can be swapped at runtime too: /web promotes an in-process
  // (core) controller to a remote one attached to a freshly started serve, so
  // the TUI and the browser share one live session.
  const [controller, setController] = React.useState(initialController);

  // Goal loop requested by the model (via `start_goal`) but not yet driven,
  // keyed by session id. Consumed when the triggering turn settles (idle), then
  // `driveGoalRounds` takes over. `activeGoalLoops` guards against re-entry on
  // the per-round idle events the loop itself produces. Refs (not state) so the
  // event subscription reads current values without re-subscribing.
  // Holds the in-process web server started by /web (--local mode) so it can be
  // torn down when the TUI exits. Null until /web starts one.
  const webServerRef = React.useRef<import("@codepilot/protocol/ws").WebSocketServerHandle | null>(null);

  const [state, dispatch] = React.useReducer(reducer, undefined, () =>
    initialState({
      sessionId: initialSession.id,
      cwd,
      model,
      permissionMode,
      agentMode: initialAgentMode,
      reasoningEffort: (() => {
        const choice = loadReasoningPref(model ?? "", initialSession.models.getProviderId());
        return reasoningEffortFromChoice(choice);
      })(),
    }),
  );

  const inputRef = React.useRef(state.input);
  // Clipboard images staged by token number: the `[image #N]` token lives in
  // the input text itself, so deleting the token abandons the image — no
  // separate discard path. Orphaned bytes drop on submit.
  const stagedImagesRef = React.useRef(new Map<number, import("@codepilot/core").ImageAttachment>());
  const imageCounterRef = React.useRef(0);
  const pasteStoreRef = React.useRef(new Map<number, string>());
  const pasteCounterRef = React.useRef(0);
  React.useEffect(() => {
    inputRef.current = state.input;
  }, [state.input]);

  // Surface a previous abnormal exit exactly once at startup —
  // dispatched rather than seeded so it flows through the same notice lifecycle
  // (auto-clear on next activity) as every other notice.
  const exitNoticeRef = React.useRef(props.initialNotice);
  React.useEffect(() => {
    if (exitNoticeRef.current) {
      dispatch({ type: "set-notice", text: exitNoticeRef.current });
      exitNoticeRef.current = undefined;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Custom slash commands discovered from .codepilot/commands/*.md and
  // ~/.codepilot/commands/*.md. Discovered once on mount (and re-discovered
  // when cwd changes). Built-in command names are reserved so custom files
  // can't shadow them.
  const [showConnect, setShowConnect] = React.useState(false);
  const [showSetup, setShowSetup] = React.useState(false);
  const [showModelPicker, setShowModelPicker] = React.useState(false);
  /** Full-screen help panel (/help). Rendered instead of the chat view. */
  const [showHelp, setShowHelp] = React.useState(false);
  const [modelPickerRows, setModelPickerRows] = React.useState<import("@codepilot/core").SelectableModel[]>([]);
  /** Remembered intensity per `${providerId}::${model}`, shown inline in the
   * `/model` picker so a switch doesn't look like it reset the choice. */
  const modelPickerEffort = React.useMemo(() => {
    const out: Record<string, string> = {};
    for (const m of modelPickerRows) {
      const choice = loadReasoningPref(m.model, m.providerId);
      if (choice !== "off") out[`${m.providerId}::${m.model}`] = choice;
    }
    return out;
  }, [modelPickerRows]);
  /** Generic ↑↓ picker overlay (provider / mode / agent / session). */
  const [selectOverlay, setSelectOverlay] = React.useState<SelectOverlayState | null>(null);
  const [textOverlay, setTextOverlay] = React.useState<TextOverlayState | null>(null);

  return {
    session,
    setSession,
    controller,
    setController,
    webServerRef,
    state,
    dispatch,
    inputRef,
    stagedImagesRef,
    imageCounterRef,
    pasteStoreRef,
    pasteCounterRef,
    showConnect,
    setShowConnect,
    showSetup,
    setShowSetup,
    showModelPicker,
    setShowModelPicker,
    showHelp,
    setShowHelp,
    modelPickerRows,
    setModelPickerRows,
    modelPickerEffort,
    selectOverlay,
    setSelectOverlay,
    textOverlay,
    setTextOverlay,
  };
}

export function useProviderActions(session: AppProps["session"], dispatch: React.Dispatch<TuiAction>) {
  // Activate a freshly connected provider (persisted server-side, switch model).
  // Shared by the standalone /connect wizard and the first-run setup guide.
  const activateProvider = React.useCallback(
    async (id: string, model: string, notify = false) => {
      try {
        // The server persists the provider on `config/upsertProvider` and
        // refreshes the live session's preset map on `session/models/set`.
        await session.models.setProvider(id, model);
        dispatch({
          type: "set-model",
          model: session.models.getModel(),
          providerId: session.models.getProviderId() ?? id,
        });
        if (notify) {
          dispatch({
            type: "set-notice",
            text: `Connected ${id} · ${model}\nUse /model to switch models.`,
          });
        }
      } catch (err: unknown) {
        dispatch({
          type: "set-notice",
          text: `Connected but switch failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [session, dispatch],
  );

  // Persist the onboarding marker (best-effort) when the setup guide closes.
  const stampOnboarded = React.useCallback(async () => {
    try {
      await tuiConfigRpc().setOnboarded(new Date().toISOString());
    } catch {
      // Marker persistence is best-effort; a failure just means the guide may
      // auto-open again next launch, which is harmless.
    }
  }, []);

  return { activateProvider, stampOnboarded };
}

export function useEventStream(
  session: AppProps["session"],
  dispatch: React.Dispatch<TuiAction>,
  maybeStartGoalLoop: ReturnType<typeof useGoalLoop>["maybeStartGoalLoop"],
  historyEpoch: number,
): React.MutableRefObject<{ flushNow(): void } | null> {
  // Streaming traffic arrives per token; committing each one would multiply
  // render work by the token count for no perceptible benefit. The coalescer
  // flushes sparse events immediately and compresses bursts into one commit
  // per frame. Control dispatches flush first (see the permission/question
  // bridges) so a prompt can never overtake the events that preceded it.
  const eventCoalescerRef = React.useRef<{ flushNow(): void } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: historyEpoch is a deliberate re-run trigger — re-subscribing replays the visible history after /rewind trims it
  React.useEffect(() => {
    const coalescer = createEventCoalescer<Event>((events) => {
      dispatch({ type: "events", events });
      if (batchEndsIdle(events)) {
        dispatch({ type: "set-busy", busy: false });
        maybeStartGoalLoop(session);
      }
    });
    eventCoalescerRef.current = coalescer;
    // `subscribe` replays history synchronously before returning. Fold that
    // burst as replay so past system notices do not toast again, and so the
    // first paint is one commit instead of one per historical event.
    const replayed: Event[] = [];
    let replaying = true;
    const unsubscribe = session.subscribe((ev: Event) => {
      if (replaying) {
        replayed.push(ev);
        return;
      }
      coalescer.push(ev);
    });
    replaying = false;
    if (replayed.length > 0) dispatch({ type: "events", events: replayed, replay: true });
    return () => {
      unsubscribe();
      // Discard, not flush: the re-run of this effect replays the history from
      // scratch, so flushing the remainder here would fold pre-teardown events
      // into a state the replay then rebuilds — after /rewind that resurrects
      // rows the user just trimmed away.
      coalescer.discard();
      eventCoalescerRef.current = null;
    };
  }, [session, maybeStartGoalLoop, historyEpoch]);
  return eventCoalescerRef;
}

export function useBridgeSubscriptions(
  permissionBridge: AppProps["permissionBridge"],
  questionBridge: AppProps["questionBridge"],
  goalBridge: AppProps["goalBridge"],
  dispatch: React.Dispatch<TuiAction>,
  recordPendingGoal: ReturnType<typeof useGoalLoop>["recordPendingGoal"],
  eventCoalescerRef: React.MutableRefObject<{ flushNow(): void } | null>,
): void {
  // 2. Permission bridge: when core calls onPermissionRequest, it pushes
  // a request into the bridge and awaits a decision. The UI side reacts
  // to the bridge's "pending" emitter by setting state.permission.
  React.useEffect(() => {
    return permissionBridge.onPending((req) => {
      eventCoalescerRef.current?.flushNow();
      dispatch({
        type: "permission-pending",
        req: {
          requestId: req.requestId,
          toolName: req.toolName,
          input: req.input,
          reason: req.reason,
          ...(req.preview ? { preview: req.preview } : {}),
          ...(req.networkDomain ? { networkDomain: req.networkDomain } : {}),
          ...(req.sandboxExpand ? { sandboxExpand: req.sandboxExpand } : {}),
          ...(req.sandboxEscalation ? { sandboxEscalation: true as const } : {}),
          ...(req.sandboxEscalationScope ? { sandboxEscalationScope: req.sandboxEscalationScope } : {}),
          ...(req.alwaysProposal ? { alwaysProposal: req.alwaysProposal } : {}),
          ...(req.profile ? { profile: req.profile } : {}),
          ...(req.provenance ? { provenance: req.provenance } : {}),
          ...(req.pluginName ? { pluginName: req.pluginName } : {}),
        },
      });
    });
  }, [permissionBridge, dispatch, eventCoalescerRef.current?.flushNow]);

  // 2b. Question bridge: when core calls onAskUser, it pushes a request into
  // the bridge and awaits answers. The UI renders QuestionPrompt and
  // resolves the waiter once every question has an answer.
  React.useEffect(() => {
    return questionBridge.onPending((req) => {
      eventCoalescerRef.current?.flushNow();
      dispatch({ type: "question-pending", req });
    });
  }, [questionBridge, dispatch, eventCoalescerRef.current?.flushNow]);

  // 2c. Goal bridge: core's onGoalRequest (from `start_goal`) records a pending
  // goal here; it is driven when the triggering turn settles idle (see effect 1).
  React.useEffect(() => {
    return goalBridge.onPending((sid, req) => {
      recordPendingGoal(sid, req);
    });
  }, [goalBridge, recordPendingGoal]);

  // 2c. Another client following the same server session answered first.
  React.useEffect(() => {
    const offP = permissionBridge.onDismiss((requestId) => dispatch({ type: "permission-resolve", requestId }));
    const offQ = questionBridge.onDismiss((requestId) => dispatch({ type: "question-resolve", requestId }));
    return () => {
      offP();
      offQ();
    };
  }, [permissionBridge, questionBridge, dispatch]);
}

export function useRunBell(busy: boolean, attentionKey?: string): void {
  // Ring the terminal bell when a run finishes or a permission/question prompt
  // starts waiting, so a user who switched away gets a nudge. Only runs long
  // enough to matter ring on finish; the bell is skipped when CODEPILOT_NO_BELL
  // is set (some terminals turn it into a noisy flash).
  const runStartRef = React.useRef<number | undefined>(undefined);
  const prevBusyRef = React.useRef(busy);
  const prevAttentionRef = React.useRef<string | undefined>(undefined);
  React.useEffect(() => {
    const prev = prevAttentionRef.current;
    prevAttentionRef.current = attentionKey;
    if (attentionKey && prev !== attentionKey && !process.env.CODEPILOT_NO_BELL) {
      process.stdout.write("\x07");
    }
  }, [attentionKey]);
  React.useEffect(() => {
    const prev = prevBusyRef.current;
    if (!prev && busy) {
      runStartRef.current = Date.now();
    } else if (prev && !busy) {
      const started = runStartRef.current;
      runStartRef.current = undefined;
      const longEnough = started === undefined || Date.now() - started >= 10_000;
      if (longEnough && !process.env.CODEPILOT_NO_BELL) {
        process.stdout.write("\x07");
      }
    }
    prevBusyRef.current = busy;
  }, [busy]);
}

export function useProjectTrustPrompt(session: AppProps["session"], cwd: string, dispatch: React.Dispatch<TuiAction>): void {
  // A session can open in another project than the one the terminal started
  // in. The request id is prefixed so the answer goes to the trust store.
  const trustAskedFor = React.useRef<string | undefined>(undefined);
  React.useEffect(() => {
    if (trustAskedFor.current === session.id) return;
    trustAskedFor.current = session.id;
    void (async () => {
      const trust = await session.meta.getProjectTrust();
      if (!trust.undecided || !trust.resourcesPresent) return;
      const grants = await tuiEngineRpc()
        .commandGrants(cwd, session.id)
        .catch(() => []);
      const copy = projectTrustCopy();
      const warning = grants.length > 0 ? `${copy.commandGrants}\n${grants.map((g) => `  /${g.name}: ${g.allowedTools.join(", ")}`).join("\n")}` : undefined;
      dispatch({
        type: "question-pending",
        req: {
          requestId: `trust:${session.id}`,
          questions: [
            {
              id: "trust",
              header: copy.header,
              question: `${copy.question} ${copy.explanation}`,
              ...(warning !== undefined ? { warning } : {}),
              options: [
                {
                  label: copy.trust,
                  description: copy.trustDetail,
                },
                {
                  label: copy.decline,
                  description: copy.declineDetail,
                },
                {
                  label: copy.later,
                  description: copy.laterDetail,
                },
              ],
            },
          ],
        },
      });
    })().catch(() => undefined);
  }, [session, cwd, dispatch]);
}

export function useTypingGate(): { typingBusy: boolean; noteTyping: () => void } {
  const [typingBusy, setTypingBusy] = React.useState(false);
  const typingTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const noteTyping = React.useCallback(() => {
    setTypingBusy(true);
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => setTypingBusy(false), 800);
  }, []);
  React.useEffect(
    () => () => {
      if (typingTimer.current) clearTimeout(typingTimer.current);
    },
    [],
  );
  return { typingBusy, noteTyping };
}

export function useTranscriptViewState(dispatch: React.Dispatch<TuiAction>) {
  // ---------------------------------------------------------------------------
  // Rendering model. The transcript lives in our own scrolling viewport: rows
  // stay mounted so they can open and close, take focus, and receive clicks. The
  // whole frame is kept shorter than the terminal so Ink never has to wipe and
  // reprint it, which is what made the old <Static> transcript immutable.
  // ---------------------------------------------------------------------------
  const { stdout } = useStdout();
  const [size, setSize] = React.useState({
    cols: stdout.columns || 80,
    rows: stdout.rows || 24,
  });
  const [viewerOpen, setViewerOpen] = React.useState(false);
  const [diffViewer, setDiffViewer] = React.useState<{
    sections: import("../diffParse.js").DiffFileSection[];
    branch?: string;
    initialPath?: string;
  } | null>(null);
  const [invocationViewer, setInvocationViewer] = React.useState<{
    entries: import("@codepilot/core").ToolInvocationLedgerEntry[];
    args?: string;
  } | null>(null);
  const [taskViewer, setTaskViewer] = React.useState<{
    jobs: import("@codepilot/core").BackgroundSubagentJob[];
  } | null>(null);
  const [interaction, dispatchInteraction] = React.useReducer(interactionReducer, initialInteraction);
  const [measurement, setMeasurement] = React.useState<{
    map: ReadonlyMap<string, number>;
    changed: ReadonlySet<string>;
  }>(() => ({ map: new Map(), changed: new Set() }));
  const entryKeysRef = React.useRef<ReadonlySet<string>>(new Set());
  const findStateRef = React.useRef<{ query: string; key: string } | null>(null);
  const indexRef = React.useRef<TranscriptIndex>(createTranscriptIndex());
  // The viewport reports after every render; returning the previous state when
  // nothing moved keeps that from re-rendering forever. Heights of rows that
  // scrolled out are retained — see mergeMeasurements.
  const onMeasure = React.useCallback((next: ReadonlyMap<string, number>) => {
    setMeasurement((prev) => {
      const merged = mergeMeasurements(prev.map, next, entryKeysRef.current);
      if (merged === prev.map) return prev;
      const changed = new Set<string>();
      for (const [key, height] of next) {
        if (entryKeysRef.current.has(key) && prev.map.get(key) !== height) changed.add(key);
      }
      return { map: merged, changed };
    });
  }, []);

  React.useEffect(() => {
    const onResize = (): void => {
      setSize({ cols: stdout.columns || 80, rows: stdout.rows || 24 });
    };
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);

  // Stray stderr writes (provider retries, library warnings) would tear the
  // frame; cli.tsx diverts them here and they surface as a notice.
  React.useEffect(
    () =>
      onCapturedStderr((text) => {
        dispatch({ type: "set-notice", text });
      }),
    [dispatch],
  );

  return {
    size,
    viewerOpen,
    setViewerOpen,
    diffViewer,
    setDiffViewer,
    invocationViewer,
    setInvocationViewer,
    taskViewer,
    setTaskViewer,
    interaction,
    dispatchInteraction,
    measured: measurement.map,
    measuredChanged: measurement.changed,
    entryKeysRef,
    findStateRef,
    indexRef,
    onMeasure,
  };
}

export function useChromeMetrics(rows: number): {
  chromeRef: React.RefObject<DOMElement>;
  transcriptHeight: number;
  liveMaxLines: number;
} {
  const chromeRef = React.useRef<DOMElement>(null);
  // null until measured: the first frame is laid out (and flushed) before the
  // layout effect below runs, so any guess at the chrome height is a guess that
  // can be too small. Too small overflows the terminal on short windows and Ink
  // answers with clearTerminal (2J 3J, wiping the scrollback), so the first frame
  // renders a minimal transcript instead.
  const [chromeHeight, setChromeHeight] = React.useState<number | null>(null);
  // Layout effect, not effect: a chrome box taller than the guess would push the
  // frame to the terminal height for one paint, and Ink answers that by clearing
  // the screen *and* the scrollback (its clearTerminal includes 3J).
  React.useLayoutEffect(() => {
    if (!chromeRef.current) return;
    const h = measureElement(chromeRef.current).height;
    if (h !== chromeHeight) setChromeHeight(h);
  });
  // Two rows of slack: Ink appends a trailing newline to every frame, and a single
  // over-wide CJK line can wrap once more than we counted.
  const transcriptHeight = chromeHeight === null ? 3 : Math.max(3, rows - chromeHeight - 2);
  const liveMaxLines = Math.max(3, transcriptHeight - 6);
  return { chromeRef, transcriptHeight, liveMaxLines };
}

export type AppStateBundle = ReturnType<typeof useAppState>;
export type AppTuiState = AppStateBundle["state"];
export type AppViewState = ReturnType<typeof useTranscriptViewState>;

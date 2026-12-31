/**
 * Root TUI component.
 *
 * Responsibilities:
 * - Hold TuiState (single source of truth).
 * - Subscribe to the Session event stream and dispatch TuiAction events.
 * - Drive the permission UI: when a permission request arrives, show the
 *   prompt and resolve the bridge's waitDecision promise when the user
 *   picks an option.
 * - Route input: slash commands → runCommand; otherwise → session.prompt.
 * - Handle Ctrl+C: cancel running prompt or exit.
 */

import { type PermissionResolution } from "@codepilot/core";
import { environmentHeaderLine, projectTrustCopy, projectTrustFailedCopy } from "@codepilot/ui-kit";
import { Box, useInput } from "ink";
import React from "react";
import { readClipboardImage } from "../clipboardImage.js";
import { buildCommandList } from "../commands.js";
import { matchesBinding } from "../keymap.js";
import { isEscape } from "../keys.js";
import { onTermMouse, type TermMouseEvent } from "../mouse.js";
import { pasteCollapse, pasteTokenLabel } from "../pasteTokens.js";
import { Spinner } from "../Spinner.js";
import { StatusBar } from "../StatusBar.js";
import { Text } from "../safeText.js";
import { nextAgentMode } from "../state.js";
import type { TuiAction } from "../stateCore.js";
import { WelcomeBanner } from "../TranscriptView.js";
import { TranscriptViewport } from "../TranscriptViewport.js";
import { color, glyph, setTheme } from "../theme.js";
import { loadThemePref, registerCustomThemes } from "../themes.js";
import { AgentDialog, dialogWindow } from "./AgentDialog.js";
import { activityLabel, clipNotice, connectionLabel } from "./helpers.js";
import {
  indexedEntryIndexForKey,
  indexedEntryMeta,
  indexedRunsForKey,
  lastFocusableIndexed,
  nextFocusableIndexed,
  syncTranscriptIndex,
  type TranscriptIndex,
  transcriptIndexEntryAtScreenY,
  transcriptIndexLayout,
  transcriptIndexScrollToShow,
  visibleTranscriptEntries,
} from "./transcriptIndex.js";
import type { AppProps } from "./types.js";
import { useGoalLoop } from "./useGoalLoop.js";
import { useModeAppliers } from "./useModeAppliers.js";
import { useSessionPicker } from "./useSessionPicker.js";
import { useStartupLifecycle } from "./useStartupLifecycle.js";
import { useTurnControl } from "./useTurnControl.js";

export type { AppProps, ConnectionInfo } from "./types.js";

import {
  type AppStateBundle,
  type AppTuiState,
  type AppViewState,
  useAppState,
  useBridgeSubscriptions,
  useChromeMetrics,
  useEventStream,
  useProjectTrustPrompt,
  useProviderActions,
  useRunBell,
  useTranscriptViewState,
  useTypingGate,
} from "./AppHooks.js";
import { DiffViewerView, DockPanels, HelpView, InvocationViewerView, TaskViewerView, ToolViewerView } from "./AppViews.js";

// User themes must be registered before resolving the saved preference —
// a custom name only validates once its file is loaded. Load errors surface
// on stderr: visible when launching from a terminal, never fatal.
const customLoad = registerCustomThemes();
for (const err of customLoad.errors) {
  console.error(`[theme] skipped ${err.file}: ${err.reason}`);
}
// Apply the saved palette before the first render so a chosen theme is active
// from the first frame (mutates the shared `color` palette in place).
setTheme(loadThemePref());

function buildTranscriptModel(args: {
  state: AppTuiState;
  session: AppProps["session"];
  connection: AppProps["connection"];
  size: AppViewState["size"];
  interaction: AppViewState["interaction"];
  measured: ReadonlyMap<string, number>;
  measuredChanged: ReadonlySet<string>;
  liveMaxLines: number;
  transcriptHeight: number;
  entryKeysRef: React.MutableRefObject<ReadonlySet<string>>;
  indexRef: React.MutableRefObject<TranscriptIndex>;
}) {
  const { state, session, connection, size, interaction, measured, measuredChanged, liveMaxLines, transcriptHeight, entryKeysRef, indexRef } = args;
  // Render-time read is deliberate: in-process the composite is recomputed
  // per call, remote it is a cache refreshed on connect/preset/model change —
  // either way the banner never displays a stale posture after a switch.
  const envSnapshot =
    (
      session as unknown as {
        getEnvironmentSnapshot?: () => import("@codepilot/ui-kit").EnvironmentHeaderInput | null;
      }
    )?.getEnvironmentSnapshot?.() ?? null;
  const welcome = (
    <WelcomeBanner
      version="1.0.0"
      model={state.model}
      providerId={state.providerId}
      cwd={state.cwd}
      agentMode={state.agentMode}
      permissionMode={state.permissionMode}
      connection={connectionLabel(connection)}
      environment={envSnapshot ? environmentHeaderLine(envSnapshot) : undefined}
      width={size.cols}
    />
  );
  const index = syncTranscriptIndex(indexRef.current, {
    rows: state.rows,
    cols: size.cols,
    interaction,
    measured,
    measuredChanged,
    busy: state.busy,
  });
  entryKeysRef.current = index.liveKeys;
  const layout = transcriptIndexLayout(index, transcriptHeight, interaction.scroll);
  // Only the visible window becomes React elements; unchanged rows are never
  // re-wrapped into closures or re-measured from scratch.
  const visibleEntries = visibleTranscriptEntries(index, layout, {
    rows: state.rows,
    welcome,
    interaction,
    liveFrom: index.settled,
    liveMaxLines,
  });
  const drilled = interaction.viewing;
  const drilledRuns = drilled ? indexedRunsForKey(index, drilled.key) : [];
  const focused = interaction.focus >= 0;
  const page = Math.max(5, Math.floor(transcriptHeight / 2));
  return { index, visibleEntries, layout, drilled, drilledRuns, focused, page, settled: index.settled };
}

function useComposerHandlers(args: {
  dispatch: React.Dispatch<TuiAction>;
  imageCounterRef: AppStateBundle["imageCounterRef"];
  stagedImagesRef: AppStateBundle["stagedImagesRef"];
  pasteCounterRef: AppStateBundle["pasteCounterRef"];
  pasteStoreRef: AppStateBundle["pasteStoreRef"];
  indexRef: React.MutableRefObject<TranscriptIndex>;
  transcriptHeight: number;
  scroll: number;
  dispatchInteraction: AppViewState["dispatchInteraction"];
}) {
  const { dispatch, imageCounterRef, stagedImagesRef, pasteCounterRef, pasteStoreRef, indexRef, transcriptHeight, scroll, dispatchInteraction } = args;
  /** Collapse large or multiline pastes into a stored token; small pastes
   * return null so the input inserts them inline. */
  const handlePasteText = (content: string): string | null => {
    const collapse = pasteCollapse(content);
    if (!collapse) return null;
    const n = ++pasteCounterRef.current;
    pasteStoreRef.current.set(n, content);
    return pasteTokenLabel(n, collapse);
  };

  /** Stage the clipboard image under a fresh token; the token text is what
   * the input box inserts at the cursor. */
  const pasteImageFromClipboard = (): string | null => {
    const img = readClipboardImage();
    if (!img) {
      dispatch({ type: "set-notice", text: "No image on the clipboard" });
      return null;
    }
    const n = ++imageCounterRef.current;
    stagedImagesRef.current.set(n, {
      mediaType: img.mimeType,
      base64: img.bytes.toString("base64"),
    });
    return `[image #${n}]`;
  };

  /** Jump the viewport + focus to the transcript entry with this key. */
  const jumpToEntry = (key: string): boolean => {
    const index = indexRef.current;
    const entryIndex = indexedEntryIndexForKey(index, key);
    if (entryIndex === undefined) return false;
    // Scroll-only: focusing here would move keypresses into transcript
    // navigation, stealing the input modality the user is in.
    const nextScroll = transcriptIndexScrollToShow(index, transcriptHeight, scroll, entryIndex);
    if (nextScroll !== scroll) dispatchInteraction({ type: "scroll-to", value: nextScroll });
    return true;
  };

  return { handlePasteText, pasteImageFromClipboard, jumpToEntry };
}

function useAppKeyInput(args: {
  state: AppTuiState;
  applyAgentMode: ReturnType<typeof useModeAppliers>["applyAgentMode"];
  setViewerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  drilled: ReturnType<typeof buildTranscriptModel>["drilled"];
  drilledRuns: ReturnType<typeof buildTranscriptModel>["drilledRuns"];
  transcriptHeight: number;
  dispatchInteraction: AppViewState["dispatchInteraction"];
  index: ReturnType<typeof buildTranscriptModel>["index"];
  interaction: AppViewState["interaction"];
  focused: boolean;
  noteTyping: () => void;
  layout: ReturnType<typeof buildTranscriptModel>["layout"];
  page: number;
  modalOpen: boolean;
  viewerOpen: boolean;
}): { moveFocus: (delta: number) => void; activate: (index: number) => void } {
  const {
    state,
    applyAgentMode,
    setViewerOpen,
    drilled,
    drilledRuns,
    transcriptHeight,
    dispatchInteraction,
    index,
    interaction,
    focused,
    noteTyping,
    layout,
    page,
    modalOpen,
    viewerOpen,
  } = args;

  const moveFocus = (delta: number): void => {
    const next = nextFocusableIndexed(index, interaction.focus, delta);
    if (next < 0) return;
    dispatchInteraction({ type: "focus", index: next });
    const scroll = transcriptIndexScrollToShow(index, transcriptHeight, interaction.scroll, next);
    if (scroll !== interaction.scroll) dispatchInteraction({ type: "scroll-to", value: scroll });
  };

  /** Open a row: sub-agent entries drill in, collapsible ones flip. */
  const activate = (entryIndex: number): void => {
    const entry = indexedEntryMeta(index, entryIndex);
    if (!entry) return;
    if (entry.drill) {
      dispatchInteraction({
        type: "enter",
        key: entry.drill.key,
        run: entry.drill.run,
      });
      return;
    }
    if (entry.interactive) dispatchInteraction({ type: "toggle", key: entry.key, open: entry.open });
  };

  useInput(
    (input, key) => {
      // Shift+Tab cycles the collaboration mode (Agent → Plan → Ask → …), the
      // same control the other clients expose as a mode switch.
      if (matchesBinding("session.cycleMode", input, key)) {
        void applyAgentMode(nextAgentMode(state.agentMode));
        return;
      }
      if (matchesBinding("transcript.toolDetails", input, key)) {
        setViewerOpen(true);
        return;
      }

      if (drilled) {
        const { maxScroll } = dialogWindow(drilledRuns[drilled.run], transcriptHeight);
        // Both keys the footer advertises close the dialog: Esc is muscle memory
        // from the prompt, Enter/Space match a confirm-shaped overlay.
        if (isEscape(input, key) || key.return || input === " ") {
          dispatchInteraction({ type: "back" });
        } else if (key.leftArrow) {
          dispatchInteraction({
            type: "run",
            delta: -1,
            count: drilledRuns.length,
          });
        } else if (key.rightArrow) {
          dispatchInteraction({
            type: "run",
            delta: 1,
            count: drilledRuns.length,
          });
        } else if (key.upArrow) {
          dispatchInteraction({ type: "scroll", delta: 1, max: maxScroll });
        } else if (key.downArrow) {
          dispatchInteraction({ type: "scroll", delta: -1, max: maxScroll });
        } else if (key.pageUp) {
          dispatchInteraction({
            type: "scroll",
            delta: Math.max(1, transcriptHeight - 8),
            max: maxScroll,
          });
        } else if (key.pageDown) {
          dispatchInteraction({
            type: "scroll",
            delta: -Math.max(1, transcriptHeight - 8),
            max: maxScroll,
          });
        }
        return;
      }

      // Tab hands the keyboard to the transcript and back. While the transcript
      // has it the prompt is disabled, so ↑/↓ mean the transcript in both places.
      if (matchesBinding("transcript.focus", input, key)) {
        dispatchInteraction({
          type: "focus",
          index: focused ? -1 : lastFocusableIndexed(index),
        });
        return;
      }
      if (focused) {
        if (isEscape(input, key)) {
          dispatchInteraction({ type: "focus", index: -1 });
          return;
        }
        if (key.upArrow) {
          moveFocus(-1);
          return;
        }
        if (key.downArrow) {
          moveFocus(1);
          return;
        }
        // Ink maps \r to `return` and \n to `enter`; PTYs and paste paths deliver
        // either, so accept both.
        if (key.return || input === "\n") {
          activate(interaction.focus);
          return;
        }
      }
      if (key.pageUp)
        dispatchInteraction({
          type: "scroll",
          delta: -page,
          max: layout.window.maxScroll,
        });
      if (key.pageDown)
        dispatchInteraction({
          type: "scroll",
          delta: page,
          max: layout.window.maxScroll,
        });
      // Typing jumps back to the live edge — the standard terminal contract
      // scrollback is for reading, input means you're participating.
      if (input.length === 1 && !key.ctrl && !key.meta && interaction.scroll > 0) {
        dispatchInteraction({ type: "reset-scroll" });
      }
      if (input.length > 0 && !key.ctrl && !key.meta) noteTyping();
    },
    { isActive: !modalOpen && !viewerOpen },
  );

  return { moveFocus, activate };
}

function useTermMouse(handler: (e: TermMouseEvent) => void): void {
  const ref = React.useRef(handler);
  ref.current = handler;
  React.useEffect(() => onTermMouse((e) => ref.current(e)), []);
}

function useAppMouse(args: {
  showHelp: boolean;
  dispatchInteraction: AppViewState["dispatchInteraction"];
  layout: ReturnType<typeof buildTranscriptModel>["layout"];
  modalOpen: boolean;
  viewerOpen: boolean;
  index: ReturnType<typeof buildTranscriptModel>["index"];
  activate: (index: number) => void;
}): void {
  const { showHelp, dispatchInteraction, layout, modalOpen, viewerOpen, index: transcriptIndex, activate } = args;
  useTermMouse((e) => {
    // The help panel routes its own clicks and wheel; letting the wheel through
    // here too would scroll the transcript hidden underneath it.
    if (showHelp) return;
    if (e.action === "release" || e.button === "none") return;
    if (e.button === "wheelUp" || e.button === "wheelDown") {
      const delta = (e.button === "wheelUp" ? 3 : -3) * (e.shift ? 3 : 1);
      dispatchInteraction({
        type: "scroll",
        delta,
        max: layout.window.maxScroll,
      });
      return;
    }
    if (e.button !== "left" || modalOpen || viewerOpen) return;
    const index = transcriptIndexEntryAtScreenY(transcriptIndex, layout, e.y);
    if (index < 0) return;
    dispatchInteraction({ type: "focus", index });
    activate(index);
  });
}

function useBackgroundTasks(args: {
  session: AppProps["session"];
  rows: AppTuiState["rows"];
  taskViewer: AppViewState["taskViewer"];
  setTaskViewer: AppViewState["setTaskViewer"];
}): { refreshTasks: () => Promise<void> } {
  const { session, rows, taskViewer, setTaskViewer } = args;
  const refreshTasks = React.useCallback(async (): Promise<void> => {
    const jobs = await session.subagents.listBackgroundSubagents();
    setTaskViewer((cur) => (cur ? { ...cur, jobs } : cur));
  }, [session, setTaskViewer]);

  const firstBackgroundTaskSignal = React.useRef(true);
  const taskViewerOpen = taskViewer !== null;
  // Keep an open task center live. Rows are only an invalidation signal; the
  // authoritative projection remains Session/core. Skip the row scan entirely
  // while the task center is closed.
  const backgroundTaskSignal = React.useMemo(() => {
    if (!taskViewerOpen) return "";
    let subagentRuns = 0;
    let notices = 0;
    for (const row of rows) {
      if (row.kind === "system_notice") notices += 1;
      if (row.kind === "tool") subagentRuns += row.tool.subagents?.length ?? 0;
    }
    return `${subagentRuns}:${notices}`;
  }, [rows, taskViewerOpen]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: backgroundTaskSignal is a deliberate re-run trigger — task progress re-arms the debounced refresh
  React.useEffect(() => {
    if (!taskViewerOpen) {
      firstBackgroundTaskSignal.current = true;
      return;
    }
    if (firstBackgroundTaskSignal.current) {
      firstBackgroundTaskSignal.current = false;
      return;
    }
    const timer = setTimeout(() => void refreshTasks().catch(() => undefined), 250);
    return () => clearTimeout(timer);
  }, [taskViewerOpen, backgroundTaskSignal, refreshTasks]);
  return { refreshTasks };
}

function useAppFoundation(props: AppProps) {
  const app = useAppState(props);
  const { session, controller, state, dispatch, setShowSetup } = app;
  const { cwd, permissionBridge, questionBridge, goalBridge } = props;
  const providers = useProviderActions(session, dispatch);

  // commands/list already includes markdown and live MCP prompt commands.
  const { customCommands, reloadCustomCommands } = useStartupLifecycle({
    session,
    cwd,
    dispatch,
    setShowSetup,
  });
  const commandList = buildCommandList(customCommands);

  // 1. Subscribe to session events. `subscribe` replays the history first
  // (core SessionPublic, RemoteSession and the mock all do), which seeds the
  // view after a resume — replaying getEvents here as well showed every
  // earlier message twice.
  // `historyEpoch` bumps after /rewind so the trimmed history is replayed.
  const [historyEpoch, setHistoryEpoch] = React.useState(0);
  const goal = useGoalLoop({
    controller,
    cwd,
    sessionId: session.id,
    dispatch,
  });
  const eventCoalescerRef = useEventStream(session, dispatch, goal.maybeStartGoalLoop, historyEpoch);
  const refreshTranscript = React.useCallback(() => {
    dispatch({ type: "clear" });
    setHistoryEpoch((n) => n + 1);
  }, [dispatch]);
  useBridgeSubscriptions(permissionBridge, questionBridge, goalBridge, dispatch, goal.recordPendingGoal, eventCoalescerRef);
  useRunBell(state.busy, state.permission?.requestId ?? state.question?.requestId);
  useProjectTrustPrompt(session, cwd, dispatch);

  const onQuestionDone = React.useCallback(
    (answers: import("@codepilot/core").QuestionAnswers) => {
      const pending = state.question;
      if (pending !== undefined) {
        if (pending.requestId.startsWith("trust:")) {
          const { trust: answer } = answers;
          const copy = projectTrustCopy();
          if (answer === copy.trust || answer === copy.decline) {
            const grant = answer === copy.trust;
            void session.meta.setProjectTrust(grant).then(
              () => {
                refreshTranscript();
                const done = projectTrustCopy();
                dispatch({
                  type: "set-notice",
                  text: grant ? done.trusted : done.declined,
                });
              },
              (err: unknown) =>
                dispatch({
                  type: "set-notice",
                  text: projectTrustFailedCopy(err),
                }),
            );
          }
        } else {
          questionBridge.resolve(pending.requestId, answers);
        }
      }
      dispatch({ type: "question-resolve" });
      dispatch({
        type: "set-status",
        status: state.busy ? "thinking" : "idle",
      });
    },
    [state.question, state.busy, questionBridge, session, refreshTranscript, dispatch],
  );

  const onPermissionDecide = React.useCallback(
    (resolution: PermissionResolution) => {
      const pending = state.permission;
      if (pending !== undefined) {
        permissionBridge.resolve(pending.requestId, resolution);
      }
      dispatch({ type: "permission-resolve" });
      dispatch({
        type: "set-status",
        status: state.busy ? "thinking" : "idle",
      });
    },
    [state.permission, state.busy, permissionBridge, dispatch],
  );

  const modeAppliers = useModeAppliers({ session, dispatch });
  const sessionPicker = useSessionPicker({
    controller,
    session,
    setSession: app.setSession,
    dispatch,
    permissionBridge,
    questionBridge,
    goalBridge,
    permissionMode: state.permissionMode,
    setSelectOverlay: app.setSelectOverlay,
    setTextOverlay: app.setTextOverlay,
    refreshTranscript,
  });
  const typing = useTypingGate();

  return {
    app,
    providers,
    customCommands,
    reloadCustomCommands,
    commandList,
    historyEpoch,
    setHistoryEpoch,
    goal,
    eventCoalescerRef,
    refreshTranscript,
    onQuestionDone,
    onPermissionDecide,
    modeAppliers,
    sessionPicker,
    typing,
  };
}

function usePresentationViewModel(dispatch: React.Dispatch<TuiAction>, state: AppTuiState, session: AppProps["session"], connection: AppProps["connection"]) {
  const view = useTranscriptViewState(dispatch);
  const { size, interaction, measured, measuredChanged, entryKeysRef, indexRef } = view;
  const { chromeRef, transcriptHeight, liveMaxLines } = useChromeMetrics(size.rows);
  const model = buildTranscriptModel({
    state,
    session,
    connection,
    size,
    interaction,
    measured,
    measuredChanged,
    liveMaxLines,
    transcriptHeight,
    entryKeysRef,
    indexRef,
  });
  return { view, size, chromeRef, transcriptHeight, liveMaxLines, model };
}

function useAppPresentation(props: AppProps, foundation: ReturnType<typeof useAppFoundation>) {
  const { app, providers, modeAppliers, sessionPicker, typing, refreshTranscript, onQuestionDone, onPermissionDecide, goal, reloadCustomCommands } = foundation;
  const {
    session,
    controller,
    state,
    dispatch,
    webServerRef,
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
    selectOverlay,
    setSelectOverlay,
    textOverlay,
    setTextOverlay,
  } = app;
  const cwd = props.cwd;
  const pendingPerm = state.permission;
  const pendingQuestion = state.question;
  const deferPermission = pendingPerm !== undefined && typing.typingBusy;

  const { view, size, chromeRef, transcriptHeight, liveMaxLines, model } = usePresentationViewModel(dispatch, state, session, props.connection);
  const { viewerOpen, setViewerOpen, invocationViewer, taskViewer, setTaskViewer, interaction, dispatchInteraction, findStateRef, indexRef, onMeasure } = view;
  const { index, visibleEntries, layout, drilled, drilledRuns, focused, page, settled } = model;
  const modalOpen =
    (pendingPerm !== undefined && !deferPermission) ||
    pendingQuestion !== undefined ||
    showConnect ||
    showSetup ||
    showModelPicker ||
    showHelp ||
    invocationViewer !== null ||
    taskViewer !== null ||
    selectOverlay !== null ||
    textOverlay !== null;

  const composer = useComposerHandlers({
    dispatch,
    imageCounterRef,
    stagedImagesRef,
    pasteCounterRef,
    pasteStoreRef,
    indexRef,
    transcriptHeight,
    scroll: interaction.scroll,
    dispatchInteraction,
  });

  const { doSubmit, doCancel, takeBackQueued } = useTurnControl({
    session,
    controller,
    cwd,
    customCommands: foundation.customCommands,
    state,
    dispatch,
    permissionBridge: props.permissionBridge,
    questionBridge: props.questionBridge,
    webServerRef,
    setShowConnect,
    setShowSetup,
    setModelPickerRows: app.setModelPickerRows,
    setShowModelPicker,
    setShowHelp,
    setDiffViewer: view.setDiffViewer,
    setInvocationViewer: view.setInvocationViewer,
    setTaskViewer,
    setSelectOverlay,
    setTextOverlay,
    jumpToEntry: composer.jumpToEntry,
    findStateRef,
    setHistoryEpoch: foundation.setHistoryEpoch,
    setController: app.setController,
    setSession: app.setSession,
    applyProvider: modeAppliers.applyProvider,
    applyPermissionMode: modeAppliers.applyPermissionMode,
    applyPreset: modeAppliers.applyPreset,
    applyAgentMode: modeAppliers.applyAgentMode,
    applyTheme: modeAppliers.applyTheme,
    applyVim: modeAppliers.applyVim,
    openSessionPicker: sessionPicker.openSessionPicker,
    openTreePicker: sessionPicker.openTreePicker,
    reloadCustomCommands,
    refreshTranscript,
    runGoal: goal.runGoal,
    resumeSessionById: sessionPicker.resumeSessionById,
    pasteStoreRef,
    stagedImagesRef,
    inputRef,
    imageCounterRef,
    initialPrompt: props.initialPrompt,
  });

  const { moveFocus, activate } = useAppKeyInput({
    state,
    applyAgentMode: modeAppliers.applyAgentMode,
    setViewerOpen,
    drilled,
    drilledRuns,
    transcriptHeight,
    dispatchInteraction,
    index,
    interaction,
    focused,
    noteTyping: typing.noteTyping,
    layout,
    page,
    modalOpen,
    viewerOpen,
  });
  useAppMouse({
    showHelp,
    dispatchInteraction,
    layout,
    modalOpen,
    viewerOpen,
    index,
    activate,
  });
  const backgroundTasks = useBackgroundTasks({
    session,
    rows: state.rows,
    taskViewer,
    setTaskViewer,
  });

  const transcript = drilled ? (
    <AgentDialog runs={drilledRuns} index={drilled.run} height={transcriptHeight} width={size.cols} scroll={interaction.scroll} />
  ) : (
    <TranscriptViewport entries={visibleEntries} layout={layout} height={transcriptHeight} scroll={interaction.scroll} onMeasure={onMeasure} />
  );

  return {
    app,
    providers,
    modeAppliers,
    sessionPicker,
    typing,
    commandList: foundation.commandList,
    refreshTranscript,
    onQuestionDone,
    onPermissionDecide,
    pendingPerm,
    pendingQuestion,
    deferPermission,
    view,
    size,
    settled,
    modalOpen,
    transcript,
    chromeRef,
    transcriptHeight,
    liveMaxLines,
    index,
    layout,
    drilled,
    drilledRuns,
    focused,
    page,
    composer,
    turn: { doSubmit, doCancel, takeBackQueued },
    backgroundTasks,
    moveFocus,
    activate,
  };
}

export function App(props: AppProps): React.ReactElement {
  const foundation = useAppFoundation(props);
  const runtime = useAppPresentation(props, foundation);
  const { app, providers, modeAppliers, commandList, onQuestionDone, onPermissionDecide } = foundation;
  const { state, session } = app;
  const { pendingPerm, pendingQuestion, deferPermission, view, size, transcript, chromeRef, composer, turn, backgroundTasks } = runtime;

  if (view.taskViewer) {
    return (
      <TaskViewerView
        session={session}
        jobs={view.taskViewer.jobs}
        width={size.cols}
        height={Math.max(6, size.rows - 1)}
        onClose={() => view.setTaskViewer(null)}
        refreshTasks={backgroundTasks.refreshTasks}
        dispatch={app.dispatch}
      />
    );
  }
  if (view.invocationViewer) {
    return (
      <InvocationViewerView
        session={session}
        viewer={view.invocationViewer}
        width={size.cols}
        height={Math.max(6, size.rows - 1)}
        onClose={() => view.setInvocationViewer(null)}
        setInvocationViewer={view.setInvocationViewer}
      />
    );
  }
  if (view.diffViewer) {
    return (
      <DiffViewerView
        viewer={view.diffViewer}
        width={size.cols}
        height={Math.max(6, size.rows - 1)}
        onClose={() => view.setDiffViewer(null)}
        dispatch={app.dispatch}
      />
    );
  }
  if (view.viewerOpen) {
    return <ToolViewerView rows={state.rows} width={size.cols} height={Math.max(6, size.rows - 1)} onClose={() => view.setViewerOpen(false)} />;
  }
  if (app.showHelp) {
    return <HelpView width={size.cols} height={Math.max(6, size.rows - 1)} state={state} onClose={() => app.setShowHelp(false)} dispatch={app.dispatch} />;
  }

  return (
    // Hard cap one row above the terminal height. The transcript height is an
    // estimate until the chrome is measured, and any frame whose output reaches
    // the terminal height makes Ink emit clearTerminal (2J 3J) — which also wipes
    // the scrollback. Clipping a row is recoverable; losing history is not.
    <Box flexDirection="column" width="100%" height={Math.max(4, size.rows - 1)} overflow="hidden">
      {transcript}

      <Box ref={chromeRef} flexDirection="column">
        {state.busy ? (
          <Box paddingX={1} marginTop={1}>
            <Spinner color={color.accent} staleAfterMs={20_000} label={activityLabel(state)} since={state.activity?.since} />
            <Text color={color.faint}>
              {" "}
              {glyph.dot} ^C stop {glyph.dot} ^O details
            </Text>
          </Box>
        ) : null}

        {state.notice !== undefined ? (
          <Box paddingX={1} marginTop={1}>
            <Text color={color.info}>{glyph.bar} </Text>
            <Box flexGrow={1}>
              <Text>{clipNotice(state.notice, Math.max(4, Math.floor(size.rows / 3)))}</Text>
            </Box>
          </Box>
        ) : null}

        {/* Permission / question / connect wizard / input */}
        <DockPanels
          deferPermission={deferPermission}
          pendingPerm={pendingPerm}
          pendingQuestion={pendingQuestion}
          state={state}
          session={session}
          onPermissionDecide={onPermissionDecide}
          onQuestionDone={onQuestionDone}
          showSetup={app.showSetup}
          showConnect={app.showConnect}
          showModelPicker={app.showModelPicker}
          modelPickerRows={app.modelPickerRows}
          modelPickerEffort={app.modelPickerEffort}
          selectOverlay={app.selectOverlay}
          textOverlay={app.textOverlay}
          setSelectOverlay={app.setSelectOverlay}
          setTextOverlay={app.setTextOverlay}
          activateProvider={providers.activateProvider}
          stampOnboarded={providers.stampOnboarded}
          setShowSetup={app.setShowSetup}
          setShowConnect={app.setShowConnect}
          setShowModelPicker={app.setShowModelPicker}
          dispatch={app.dispatch}
          cwd={props.cwd}
          size={size}
          commandList={commandList}
          editorMode={modeAppliers.editorMode}
          stagedImagesRef={app.stagedImagesRef}
          pasteImageFromClipboard={composer.pasteImageFromClipboard}
          handlePasteText={composer.handlePasteText}
          inputRef={app.inputRef}
          dispatchInteraction={view.dispatchInteraction}
          doSubmit={turn.doSubmit}
          doCancel={turn.doCancel}
          takeBackQueued={turn.takeBackQueued}
        />

        {/* Status bar */}
        <StatusBar
          state={state}
          statusLineConfig={session.introspection.getStatusLineConfig()}
          cwd={props.cwd}
          version="1.0.0"
          rateLimit={session.introspection.getRateLimitSnapshot()}
        />
      </Box>
    </Box>
  );
}

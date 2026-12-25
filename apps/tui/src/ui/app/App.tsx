/**
 * Root TUI component.
 *
 * Responsibilities:
 * - Hold TuiState (single source of truth).
 * - Subscribe to the Session event stream and dispatch TuiAction events.
 * - Drive the permission UI: when a permission request arrives, show the
 * prompt and resolve the bridge's waitDecision promise when the user
 * picks an option.
 * - Route input: slash commands → runCommand; otherwise → session.prompt.
 * - Handle Ctrl+C: cancel running prompt or exit.
 */

import { type Event, listMcpPromptSlashCommands, type PermissionResolution, projectCommandToolGrants, reasoningEffortFromChoice } from "@codepilot/core";
import { Box, type DOMElement, measureElement, useInput, useStdout } from "ink";
import React from "react";
import { onCapturedStderr } from "../../stderrCapture.js";
import { VERSION } from "../../version.js";
import { BackgroundTasksPanel } from "../BackgroundTasksPanel.js";
import { ConnectWizard } from "../ConnectWizard.js";
import { readClipboardImage } from "../clipboardImage.js";
import { buildCommandList } from "../commands.js";

import { DiffViewer } from "../DiffViewer.js";

import { HelpPanel } from "../HelpPanel.js";
import { InputBox } from "../InputBox.js";
import { InvocationPanel } from "../InvocationPanel.js";
import { initialInteraction, interactionReducer } from "../interaction.js";
import { matchesBinding } from "../keymap.js";
import { isEscape } from "../keys.js";
import { ModelPicker } from "../ModelPicker.js";
import { applyReasoningEffort, effortChoicesForModel } from "../modelEffort.js";
import { recordRecentModel } from "../modelRecents.js";
import { onTermMouse, type TermMouseEvent } from "../mouse.js";
import { PermissionPrompt } from "../PermissionPrompt.js";
import { pasteCollapse, pasteTokenLabel } from "../pasteTokens.js";
import { QuestionPrompt } from "../QuestionPrompt.js";
import { QueueDock } from "../QueueDock.js";
import { loadReasoningPref, reasoningChoiceLabel } from "../reasoningPref.js";
import { SetupWizard } from "../SetupWizard.js";
import { Spinner } from "../Spinner.js";
import { StatusBar } from "../StatusBar.js";
import { Text } from "../safeText.js";

import { batchEndsIdle, initialState, nextAgentMode, reducer, rowKeys, settledCount } from "../state.js";
import { ToolViewer } from "../ToolViewer.js";
import { WelcomeBanner } from "../TranscriptView.js";
import { entryAtScreenY, mergeMeasurements, TranscriptViewport, viewportLayout } from "../TranscriptViewport.js";
import { color, glyph, setTheme } from "../theme.js";
import { loadThemePref, registerCustomThemes } from "../themes.js";
import { AgentDialog, dialogWindow } from "./AgentDialog.js";

import { buildTranscriptEntries, lastFocusable, nextFocusable, runsForKey, scrollToShow } from "./entries.js";
import { activityLabel, clipNotice, connectionLabel } from "./helpers.js";
import { OverlayHost, type SelectOverlayState, type TextOverlayState } from "./OverlayHost.js";

import type { AppProps } from "./types.js";
import { useGoalLoop } from "./useGoalLoop.js";
import { useModeAppliers } from "./useModeAppliers.js";
import { useSessionPicker } from "./useSessionPicker.js";
import { useStartupLifecycle } from "./useStartupLifecycle.js";
import { countImageTokens, useTurnControl } from "./useTurnControl.js";
import { createEventCoalescer, environmentHeaderLine } from "@codepilot/ui-kit";

export type { AppProps, ConnectionInfo } from "./types.js";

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

export function App(props: AppProps): React.ReactElement {
  const {
    session: initialSession,
    controller: initialController,
    permissionBridge,
    questionBridge,
    goalBridge,
    cwd,
    model,
    permissionMode,
    initialAgentMode,
    initialPrompt,
    connection,
  } = props;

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
  const [modelPickerRows, setModelPickerRows] = React.useState<
    import("@codepilot/core").SelectableModel[]
  >([]);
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

  const { customCommands, reloadCustomCommands } = useStartupLifecycle({
    session,
    cwd,
    dispatch,
    setShowSetup,
  });

 // Activate a freshly connected provider (reload config, merge, switch model).
 // Shared by the standalone /connect wizard and the first-run setup guide.
  const activateProvider = React.useCallback(
    async (id: string, model: string, notify = false) => {
      try {
        const { loadConfigWithSources } = await import("@codepilot/core");
        const { config } = await loadConfigWithSources(cwd);
        session.models.mergeProviders(config.providers ?? {});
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
    [cwd, session],
  );

 // Persist the onboarding marker (best-effort) when the setup guide closes.
  const stampOnboarded = React.useCallback(async () => {
    try {
      const { readUserConfigFile, writeUserConfigFile } = await import(
        "@codepilot/core"
      );
      const { raw } = await readUserConfigFile();
      raw.onboardedAt = new Date().toISOString();
      await writeUserConfigFile(raw);
    } catch {
  // Marker persistence is best-effort; a failure just means the guide may
  // auto-open again next launch, which is harmless.
    }
  }, []);

 // Merged custom + live MCP prompt slash commands. MCP side is read live each
 // render so prompts/list_changed (manager cache refresh) shows up without a
 // separate invalidation channel; listAllPrompts is in-memory and cheap.
  const takenCustomNames = React.useMemo(
    () => new Set(customCommands.map((c) => c.name.toLowerCase())),
    [customCommands],
  );
  const allCustomCommands = [
    ...customCommands,
    ...listMcpPromptSlashCommands(session.introspection.getMcpManager(), {
      takenNames: takenCustomNames,
    }),
  ];

 // Built-ins + custom markdown + live MCP prompts for the `/` autocomplete.
  const commandList = buildCommandList(allCustomCommands);

 // 1. Subscribe to session events. `subscribe` replays the history first
 // (core SessionPublic, RemoteSession and the mock all do), which seeds the
 // view after a resume — replaying getEvents here as well showed every
 // earlier message twice.
  // `historyEpoch` bumps after /rewind so the trimmed history is replayed.
  const [historyEpoch, setHistoryEpoch] = React.useState(0);
  const { recordPendingGoal, maybeStartGoalLoop, runGoal } = useGoalLoop({
    controller,
    cwd,
    dispatch,
  });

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

  const refreshTranscript = React.useCallback(() => {
    dispatch({ type: "clear" });
    setHistoryEpoch((n) => n + 1);
  }, []);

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
          ...(req.alwaysProposal ? { alwaysProposal: req.alwaysProposal } : {}),
        },
      });
    });
  }, [permissionBridge]);

 // 2b. Question bridge: when core calls onAskUser, it pushes a request into
 // the bridge and awaits answers. The UI renders QuestionPrompt and
 // resolves the waiter once every question has an answer.
  React.useEffect(() => {
    return questionBridge.onPending((req) => {
      eventCoalescerRef.current?.flushNow();
      dispatch({ type: "question-pending", req });
    });
  }, [questionBridge]);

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
  }, [permissionBridge, questionBridge]);

  // Ring the terminal bell when a run finishes, so a user who switched away
  // gets a nudge. Only for runs long enough to matter, and the bell is skipped
  // when CODEPILOT_NO_BELL is set (some terminals turn it into a noisy flash).
  const runStartRef = React.useRef<number | undefined>(undefined);
  const prevBusyRef = React.useRef(state.busy);
  React.useEffect(() => {
    const prev = prevBusyRef.current;
    if (!prev && state.busy) {
      runStartRef.current = Date.now();
    } else if (prev && !state.busy) {
      const started = runStartRef.current;
      runStartRef.current = undefined;
      const longEnough = started === undefined || Date.now() - started >= 10_000;
      if (longEnough && !process.env.CODEPILOT_NO_BELL) {
        process.stdout.write("\x07");
      }
    }
    prevBusyRef.current = state.busy;
  }, [state.busy]);

 // Project trust prompt: once per session, when the project carries gated
 // resources and no decision exists yet, ask before the first prompt. The
 // synthetic request id is prefixed so the done-handler can route the answer
 // to the trust store instead of the agent question bridge.
  const trustAskedFor = React.useRef<string | undefined>(undefined);
  React.useEffect(() => {
    const s = session as unknown as {
      id?: string;
      getProjectTrust?: () => Promise<{ trusted: boolean; undecided: boolean; resourcesPresent: boolean }>;
    };
    if (typeof s.getProjectTrust !== "function" || s.id === undefined) return;
    if (trustAskedFor.current === s.id) return;
    trustAskedFor.current = s.id;
    void (async () => {
      const t = await s.getProjectTrust!();
      if (!t.undecided || !t.resourcesPresent) return;
      const grants = await projectCommandToolGrants(cwd).catch(() => []);
      const warning = grants.length > 0
        ? `Project slash commands pre-approve tools for one turn:\n${grants
            .map((g) => `  /${g.name}: ${g.allowedTools.join(", ")}`)
            .join("\n")}`
        : undefined;
      dispatch({
        type: "question-pending",
        req: {
          requestId: `trust:${s.id}`,
          questions: [{
            id: "trust",
            header: "Project trust",
            question:
              "Trust this project? Its .codepilot config, .mcp.json, skills, commands and workspace instructions (AGENTS.md/CODEPILOT.md) only load for trusted projects.",
            ...(warning !== undefined ? { warning } : {}),
            options: [
              { label: "Trust project", description: "Remembered — applies to every session in this project." },
              { label: "Do not trust", description: "Remembered — project resources stay unloaded." },
              { label: "Skip for now", description: "Stay untrusted this session; asked again next time." },
            ],
          }],
        },
      });
    })().catch(() => undefined);
  }, [session, cwd]);

  const onQuestionDone = React.useCallback(
    (answers: import("@codepilot/core").QuestionAnswers) => {
      const pending = state.question;
      if (pending !== undefined) {
        if (pending.requestId.startsWith("trust:")) {
          const answer = answers.trust;
          const s = session as { meta?: { setProjectTrust?: (trusted: boolean) => Promise<unknown> } };
          if (answer === "Trust project" && typeof s.meta?.setProjectTrust === "function") {
            void s.meta!.setProjectTrust!(true).then(() => {
              refreshTranscript();
              dispatch({ type: "set-notice", text: "Project trusted — resources reloaded." });
            }).catch(() => undefined);
          } else if (answer === "Do not trust" && typeof s.meta?.setProjectTrust === "function") {
            void s.meta!.setProjectTrust!(false).catch(() => undefined);
          }
        } else {
          questionBridge.resolve(pending.requestId, answers);
        }
      }
      dispatch({ type: "question-resolve" });
      dispatch({ type: "set-status", status: state.busy ? "thinking" : "idle" });
    },
    [state.question, state.busy, questionBridge, session, refreshTranscript],
  );

  const onPermissionDecide = React.useCallback(
    (resolution: PermissionResolution) => {
      const pending = state.permission;
      if (pending !== undefined) {
        permissionBridge.resolve(pending.requestId, resolution);
      }
      dispatch({ type: "permission-resolve" });
      dispatch({ type: "set-status", status: state.busy ? "thinking" : "idle" });
    },
    [state.permission, state.busy, permissionBridge],
  );

  const {
    editorMode,
    applyProvider,
    applyPermissionMode,
    applyPreset,
    applyTheme,
    applyVim,
    applyAgentMode,
  } = useModeAppliers({ session, dispatch });

  const {
    resumeSessionById,
    openSessionPicker,
    openTreePicker,
  } = useSessionPicker({
    controller,
    session,
    setSession,
    dispatch,
    permissionBridge,
    questionBridge,
    goalBridge,
    permissionMode: state.permissionMode,
    setSelectOverlay,
    setTextOverlay,
    refreshTranscript,
  });

 // 3. Submit handler.

  const pendingPerm = state.permission;
  const pendingQuestion = state.question;

 // ---------------------------------------------------------------------------
 // Rendering model. The transcript lives in our own scrolling viewport: rows
 // stay mounted so they can open and close, take focus, and receive clicks. The
 // whole frame is kept shorter than the terminal so Ink never has to wipe and
 // reprint it, which is what made the old <Static> transcript immutable.
 // ---------------------------------------------------------------------------
  const { stdout } = useStdout();
  const [size, setSize] = React.useState({ cols: stdout.columns || 80, rows: stdout.rows || 24 });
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
  const [measured, setMeasured] = React.useState<ReadonlyMap<string, number>>(() => new Map());
  const entryKeysRef = React.useRef<ReadonlySet<string>>(new Set());
  const findStateRef = React.useRef<{ query: string; key: string } | null>(null);
  const entriesRef = React.useRef<readonly import("./entries.js").TranscriptEntry[]>([]);
  const heightsRef = React.useRef<readonly number[]>([]);
  // The viewport reports after every render; returning the previous state when
  // nothing moved keeps that from re-rendering forever. Heights of rows that
  // scrolled out are retained — see mergeMeasurements.
  const onMeasure = React.useCallback((next: ReadonlyMap<string, number>) => {
    setMeasured((prev) => mergeMeasurements(prev, next, entryKeysRef.current));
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
    [],
  );

  const keys = rowKeys(state.rows);
  const settled = settledCount(state.rows, state.busy);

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
  const transcriptHeight =
    chromeHeight === null ? 3 : Math.max(3, size.rows - chromeHeight - 2);
  const liveMaxLines = Math.max(3, transcriptHeight - 6);

  const modalOpen =
    pendingPerm !== undefined ||
    pendingQuestion !== undefined ||
    showConnect ||
    showSetup ||
    showModelPicker ||
    showHelp ||
    invocationViewer !== null ||
    taskViewer !== null ||
    selectOverlay !== null ||
    textOverlay !== null;

  // Render-time read is deliberate: in-process the composite is recomputed
  // per call, remote it is a cache refreshed on connect/preset/model change —
  // either way the banner never displays a stale posture after a switch.
  const envSnapshot = (
    session as unknown as { getEnvironmentSnapshot?: () => import("@codepilot/ui-kit").EnvironmentHeaderInput | null }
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
  const entries = buildTranscriptEntries({
    rows: state.rows,
    keys,
    cols: size.cols,
    interaction,
    welcome,
    liveFrom: settled,
    liveMaxLines,
  });
  // Estimated heights are guesses; every rendered row reports its real height so
  // the window arithmetic matches the screen. Pruned to live keys each render so
  // a long session does not accumulate measurements for discarded rows.
  entryKeysRef.current = new Set(entries.map((e) => e.key));
  const heights = entries.map((e) => measured.get(e.key) ?? e.height);
  entriesRef.current = entries;
  heightsRef.current = heights;
  const layout = viewportLayout(heights, transcriptHeight, interaction.scroll);
  const drilled = interaction.viewing;
  const drilledRuns = drilled ? runsForKey(state.rows, keys, drilled.key) : [];
  const focused = interaction.focus >= 0;
  const page = Math.max(5, Math.floor(transcriptHeight / 2));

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
    stagedImagesRef.current.set(n, { mediaType: img.mimeType, base64: img.bytes.toString("base64") });
    return `[image #${n}]`;
  };

  /** Jump the viewport + focus to the transcript entry with this key. */
  const jumpToEntry = (key: string): boolean => {
    const index = entriesRef.current.findIndex((e) => e.key === key);
    if (index < 0) return false;
    // Scroll-only: focusing here would move keypresses into transcript
    // navigation, stealing the input modality the user is in.
    const hs = heightsRef.current;
    const scroll = scrollToShow(hs, transcriptHeight, interaction.scroll, index);
    if (scroll !== interaction.scroll) dispatchInteraction({ type: "scroll-to", value: scroll });
    return true;
  };

  const { doSubmit, doCancel, takeBackQueued } = useTurnControl({
    session,
    controller,
    cwd,
    customCommands,
    state,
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
    pasteStoreRef,
    stagedImagesRef,
    inputRef,
    imageCounterRef,
    initialPrompt,
  });

  const moveFocus = (delta: number): void => {
    const next = nextFocusable(entries, interaction.focus, delta);
    if (next < 0) return;
    dispatchInteraction({ type: "focus", index: next });
    const scroll = scrollToShow(heights, transcriptHeight, interaction.scroll, next);
    if (scroll !== interaction.scroll) dispatchInteraction({ type: "scroll-to", value: scroll });
  };

  /** Open a row: sub-agent entries drill in, collapsible ones flip. */
  const activate = (index: number): void => {
    const entry = entries[index];
    if (!entry) return;
    if (entry.drill) {
      dispatchInteraction({ type: "enter", key: entry.drill.key, run: entry.drill.run });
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
          dispatchInteraction({ type: "run", delta: -1, count: drilledRuns.length });
        } else if (key.rightArrow) {
          dispatchInteraction({ type: "run", delta: 1, count: drilledRuns.length });
        } else if (key.upArrow) {
          dispatchInteraction({ type: "scroll", delta: 1, max: maxScroll });
        } else if (key.downArrow) {
          dispatchInteraction({ type: "scroll", delta: -1, max: maxScroll });
        } else if (key.pageUp) {
          dispatchInteraction({ type: "scroll", delta: Math.max(1, transcriptHeight - 8), max: maxScroll });
        } else if (key.pageDown) {
          dispatchInteraction({ type: "scroll", delta: -Math.max(1, transcriptHeight - 8), max: maxScroll });
        }
        return;
      }

      // Tab hands the keyboard to the transcript and back. While the transcript
      // has it the prompt is disabled, so ↑/↓ mean the transcript in both places.
      if (matchesBinding("transcript.focus", input, key)) {
        dispatchInteraction({ type: "focus", index: focused ? -1 : lastFocusable(entries) });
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
      if (key.pageUp) dispatchInteraction({ type: "scroll", delta: -page, max: layout.window.maxScroll });
      if (key.pageDown) dispatchInteraction({ type: "scroll", delta: page, max: layout.window.maxScroll });
      // Typing jumps back to the live edge — the standard terminal contract
      // scrollback is for reading, input means you're participating.
      if (input.length === 1 && !key.ctrl && !key.meta && interaction.scroll > 0) {
        dispatchInteraction({ type: "reset-scroll" });
      }
    },
    { isActive: !modalOpen && !viewerOpen },
  );

  // Clicks and the wheel. The frame is anchored at the top of the screen (cli.tsx
  // clears before the first paint), so a mouse row maps straight to a viewport
  // line without any scroll-offset bookkeeping.
  const mouseRef = React.useRef<(e: TermMouseEvent) => void>(() => {});
  mouseRef.current = (e) => {
    // The help panel routes its own clicks and wheel; letting the wheel through
    // here too would scroll the transcript hidden underneath it.
    if (showHelp) return;
    if (e.action === "release" || e.button === "none") return;
    if (e.button === "wheelUp" || e.button === "wheelDown") {
      const delta = (e.button === "wheelUp" ? 3 : -3) * (e.shift ? 3 : 1);
      dispatchInteraction({ type: "scroll", delta, max: layout.window.maxScroll });
      return;
    }
    if (e.button !== "left" || modalOpen || viewerOpen) return;
    const index = entryAtScreenY(heights, layout, e.y);
    if (index < 0) return;
    dispatchInteraction({ type: "focus", index });
    activate(index);
  };
  React.useEffect(() => onTermMouse((e) => mouseRef.current(e)), []);

  const transcript = drilled ? (
    <AgentDialog
      runs={drilledRuns}
      index={drilled.run}
      height={transcriptHeight}
      width={size.cols}
      scroll={interaction.scroll}
    />
  ) : (
    <TranscriptViewport
      entries={entries}
      heights={heights}
      height={transcriptHeight}
      scroll={interaction.scroll}
      onMeasure={onMeasure}
    />
  );

  const refreshTasks = React.useCallback(async (): Promise<void> => {
    const jobs = await session.subagents.listBackgroundSubagents();
    setTaskViewer((cur) => cur ? { ...cur, jobs } : cur);
  }, [session]);

  // Keep an open task center live. Rows are only an invalidation signal; the
  // authoritative projection remains Session/core.
  const backgroundTaskSignal = React.useMemo(() => {
    let subagentRuns = 0;
    let notices = 0;
    for (const row of state.rows) {
      if (row.kind === "system_notice") notices += 1;
      if (row.kind === "tool") subagentRuns += row.tool.subagents?.length ?? 0;
    }
    return `${subagentRuns}:${notices}`;
  }, [state.rows]);
  const firstBackgroundTaskSignal = React.useRef(true);
  const taskViewerOpen = taskViewer !== null;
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

  if (taskViewer) {
    return (
      <Box flexDirection="column" width="100%" height={Math.max(6, size.rows - 1)}>
        <BackgroundTasksPanel
          jobs={taskViewer.jobs}
          width={size.cols}
          height={Math.max(6, size.rows - 1)}
          onClose={() => setTaskViewer(null)}
          onRefresh={refreshTasks}
          onWait={async (job) => {
            await session.subagents.waitBackgroundSubagent(job.sessionId).catch((err: unknown) => {
              dispatch({ type: "set-notice", text: `Failed to wait for ${job.sessionId}: ${err instanceof Error ? err.message : String(err)}` });
            });
            await refreshTasks();
          }}
          onInterrupt={async (job) => {
            try {
              const interrupted = await Promise.resolve(session.subagents.interruptBackgroundSubagent(job.sessionId));
              dispatch({
                type: "set-notice",
                text: interrupted ? `Interrupting background sub-agent ${job.sessionId}.` : `Background sub-agent ${job.sessionId} is not live or already finished.`,
              });
            } catch (err: unknown) {
              dispatch({ type: "set-notice", text: `Failed to interrupt ${job.sessionId}: ${err instanceof Error ? err.message : String(err)}` });
            }
            await refreshTasks();
          }}
        />
      </Box>
    );
  }

  if (invocationViewer) {
    return (
      <Box flexDirection="column" width="100%" height={Math.max(6, size.rows - 1)}>
        <InvocationPanel
          entries={invocationViewer.entries}
          {...(invocationViewer.args !== undefined ? { args: invocationViewer.args } : {})}
          width={size.cols}
          height={Math.max(6, size.rows - 1)}
          onClose={() => setInvocationViewer(null)}
          onRefresh={async () => {
            const entries = await session.introspection.getToolInvocationLedger();
            setInvocationViewer((cur) => cur ? { ...cur, entries } : cur);
          }}
        />
      </Box>
    );
  }

  if (diffViewer) {
    return (
      <Box flexDirection="column" width="100%" height={Math.max(6, size.rows - 1)}>
        <DiffViewer
          sections={diffViewer.sections}
          width={size.cols}
          height={Math.max(6, size.rows - 1)}
          {...(diffViewer.branch !== undefined ? { branch: diffViewer.branch } : {})}
          {...(diffViewer.initialPath !== undefined ? { initialPath: diffViewer.initialPath } : {})}
          onClose={() => setDiffViewer(null)}
          onAsk={(filePath, diff) => {
            setDiffViewer(null);
            // Attach the actual diff so the model reviews what
            // the user is looking at, not whatever the tree contains later.
            // The composer stays editable before sending.
            const body = diff.split("\n").slice(0, 200).join("\n");
            dispatch({
              type: "set-input",
              value: `Review these uncommitted changes in ${filePath} — walk me through what changed and flag anything risky.\n\n\`\`\`diff\n${body}\n\`\`\``,
            });
          }}
        />
      </Box>
    );
  }

  if (viewerOpen) {
    return (
      <Box flexDirection="column" width="100%" height={Math.max(6, size.rows - 1)}>
        <ToolViewer
          rows={state.rows}
          width={size.cols}
          height={Math.max(6, size.rows - 1)}
          onClose={() => setViewerOpen(false)}
        />
      </Box>
    );
  }

  if (showHelp) {
    return (
      <Box flexDirection="column" width="100%" height={Math.max(6, size.rows - 1)} overflow="hidden">
        <HelpPanel
          width={size.cols}
          height={Math.max(6, size.rows - 1)}
          version={VERSION}
          model={state.model}
          onClose={() => setShowHelp(false)}
          onInsert={(command) => {
            setShowHelp(false);
            dispatch({ type: "set-input", value: command });
          }}
        />
      </Box>
    );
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
          <Spinner
            color={color.accent}
            staleAfterMs={20_000}
            label={activityLabel(state)}
            since={state.activity?.since}
          />
          <Text color={color.faint}> {glyph.dot} ^C stop {glyph.dot} ^O details</Text>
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
      {pendingPerm !== undefined ? (
        <Box paddingX={1} marginY={1}>
          <PermissionPrompt
            toolName={pendingPerm.toolName}
            input={pendingPerm.input}
            reason={pendingPerm.reason}
            provenance={pendingPerm.provenance}
            preview={pendingPerm.preview}
            networkDomain={pendingPerm.networkDomain}
            alwaysProposal={pendingPerm.alwaysProposal}
            sandboxExpand={pendingPerm.sandboxExpand}
            sandboxEscalation={pendingPerm.sandboxEscalation}
            queued={state.queuedPermissions}
            onDecide={onPermissionDecide}
            {...(typeof (session as unknown as { explainPermission?: unknown }).explainPermission === "function"
              ? {
                  onExplain: () =>
                    (session as unknown as {
                      explainPermission: (toolName: string, input: unknown, reason?: string) => Promise<string>;
                    }).explainPermission(pendingPerm.toolName, pendingPerm.input, pendingPerm.reason),
                }
              : {})}
          />
        </Box>
      ) : pendingQuestion !== undefined ? (
        <Box paddingX={1} marginY={1}>
          <QuestionPrompt request={pendingQuestion} onDone={onQuestionDone} />
        </Box>
      ) : showSetup ? (
        <Box paddingX={1} marginY={1}>
          <SetupWizard
            existingIds={Object.keys(
              (session.meta.getConfig() as { providers?: Record<string, unknown> }).providers ?? {},
            )}
            providers={
              (session.meta.getConfig() as { providers?: Record<string, unknown> }).providers ?? {}
            }
            hasProvider={
              Object.keys(
                (session.meta.getConfig() as { providers?: Record<string, unknown> }).providers ?? {},
              ).length > 0
            }
            onProviderConnected={(result) => {
              void activateProvider(result.id, result.model);
            }}
            onDone={(lines) => {
              setShowSetup(false);
              void stampOnboarded();
              dispatch({
                type: "set-notice",
                text: `Setup complete:\n${lines.join("\n")}\nRe-run anytime with /setup.`,
              });
            }}
          />
        </Box>
      ) : showConnect ? (
        <Box paddingX={1} marginY={1}>
          <ConnectWizard
            existingIds={Object.keys(
              (session.meta.getConfig() as { providers?: Record<string, unknown> }).providers ?? {},
            )}
            providers={
              (session.meta.getConfig() as { providers?: Record<string, unknown> }).providers ?? {}
            }
            onDone={(result) => {
              setShowConnect(false);
              if (result.cancelled || !result.id) {
                dispatch({ type: "set-notice", text: "Connect cancelled" });
                return;
              }
              void activateProvider(result.id, result.model, true);
            }}
          />
        </Box>
      ) : showModelPicker ? (
        <Box paddingX={1} marginY={1}>
          <ModelPicker
            models={modelPickerRows}
            currentModel={session.models.getModel()}
            currentProviderId={session.models.getProviderId()}
            effortByKey={modelPickerEffort}
            onCancel={() => {
              setShowModelPicker(false);
              dispatch({ type: "set-notice", text: undefined });
            }}
            onPick={(m) => {
              setShowModelPicker(false);
              void (async () => {
                try {
                  // Carry the model's remembered intensity into the switch, so
                  // picking a model also restores (or clears) its effort.
                  const choice = loadReasoningPref(m.model, m.providerId);
                  const effort = reasoningEffortFromChoice(choice);
                  const choices = effortChoicesForModel(session, m.providerId, m.model);
                  const applicable = choices.includes(choice) ? effort : undefined;
                  await session.models.setModel(m.model, m.providerId);
                  recordRecentModel(m.model, m.providerId);
                  await applyReasoningEffort(session, applicable ? effort! : "off");
                  dispatch({
                    type: "set-model",
                    model: session.models.getModel(),
                    providerId: session.models.getProviderId() ?? m.providerId,
                    reasoningEffort: applicable,
                  });
                  dispatch({
                    type: "set-notice",
                    text: choices.length > 0
                      ? `Model → ${m.providerId}/${m.model} · ${reasoningChoiceLabel(choice)}`
                      : `Model → ${m.providerId}/${m.model}`,
                  });
                } catch (err: unknown) {
                  dispatch({
                    type: "set-notice",
                    text: `Failed to set model: ${err instanceof Error ? err.message : String(err)}`,
                  });
                }
              })();
            }}
          />
        </Box>
      ) : selectOverlay || textOverlay ? (
        <OverlayHost
          selectOverlay={selectOverlay}
          setSelectOverlay={setSelectOverlay}
          textOverlay={textOverlay}
          setTextOverlay={setTextOverlay}
        />
      ) : (
        <Box paddingX={1} marginTop={1} flexDirection="column">
          <QueueDock items={state.followUps} width={size.cols - 4} />
          <InputBox
            imageCount={countImageTokens(state.input, stagedImagesRef.current)}
            onPasteImage={pasteImageFromClipboard}
            onPasteText={handlePasteText}
            value={state.input}
            onChange={(v) => {
              inputRef.current = v;
              dispatch({ type: "set-input", value: v });
            }}
            onSubmit={(t, delivery) => {
              inputRef.current = "";
              dispatch({ type: "set-input", value: "" });
              dispatchInteraction({ type: "reset-scroll" });
              void doSubmit(t, delivery);
            }}
            onCancel={doCancel}
            onTakeBackQueued={takeBackQueued}
            vimMode={editorMode === "vim"}
            onNotice={(text) => dispatch({ type: "set-notice", text })}
            disabled={!!state.permission || !!state.question}
            busy={state.busy}
            queueCount={state.followUps.length}
            cwd={cwd}
            commands={commandList}
            placeholder={
              state.busy
                ? "Working… Enter steers · Ctrl+Q queues · Ctrl+X interrupts"
                : "Ask anything · / for commands · @ to add files"
            }
          />
        </Box>
      )}

      {/* Status bar */}
      <StatusBar
        state={state}
        statusLineConfig={session.introspection.getStatusLineConfig()}
        cwd={cwd}
        version="1.0.0"
        rateLimit={session.introspection.getRateLimitSnapshot()}
      />
      </Box>
    </Box>
  );
}

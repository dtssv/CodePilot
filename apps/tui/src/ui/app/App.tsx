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

import {
  abortUserBash,
  buildBranchRows,
  summarizeBranchEvent,
  type AgentMode,
  discoverSlashCommands,
  projectCommandToolGrants,
  driveGoalRounds,
  type Event,
  killAllJobs,
  listMcpPromptSlashCommands,
  type PermissionMode,
  type PermissionPresetName,
  type PermissionResolution,
  type RichSessionSummary,reasoningEffortFromChoice, reasoningEffortToChoice,
  type SandboxStatus,
  type Session,
  type SlashCommand,
  sameCwd
} from "@codepilot/core";
import { Box, type DOMElement, measureElement, useInput, useStdout } from "ink";
import { Text } from "../safeText.js";
import React from "react";
import { onCapturedStderr } from "../../stderrCapture.js";
import { readClipboardImage } from "../clipboardImage.js";
import { expandPasteTokens, pasteCollapse, pasteTokenLabel } from "../pasteTokens.js";

const IMAGE_TOKEN_RE = /\[image #(\d+)\]/g;

/** Staged images whose tokens still appear in the text, in token order. */
function imagesForTokens(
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
function countImageTokens(text: string, staged: ReadonlyMap<number, unknown>): number {
  return [...text.matchAll(IMAGE_TOKEN_RE)].filter((m) => staged.has(Number(m[1]))).length;
}
import { VERSION } from "../../version.js";
import { ConnectWizard } from "../ConnectWizard.js";
import { BUILTIN_COMMAND_NAMES, buildCommandList } from "../commands.js";
import type { GoalBridge, PermissionBridge, QuestionBridge, SessionController } from "../controller.js";
import { type EditorMode, loadEditorMode, saveEditorMode } from "../editorMode.js";
import { HelpPanel } from "../HelpPanel.js";
import { InvocationPanel } from "../InvocationPanel.js";
import { BackgroundTasksPanel } from "../BackgroundTasksPanel.js";
import { DiffViewer } from "../DiffViewer.js";
import { InputBox } from "../InputBox.js";
import { initialInteraction, interactionReducer } from "../interaction.js";
import { isEscape } from "../keys.js";
import { ModelPicker } from "../ModelPicker.js";
import { recordRecentModel } from "../modelRecents.js";
import { applyReasoningEffort, effortChoicesForModel } from "../modelEffort.js";
import { onTermMouse, type TermMouseEvent } from "../mouse.js";
import { PermissionPrompt } from "../PermissionPrompt.js";
import { QuestionPrompt } from "../QuestionPrompt.js";
import { QueueDock } from "../QueueDock.js";
import { loadReasoningPref, reasoningChoiceLabel } from "../reasoningPref.js";
import { SelectMenu, type SelectAction, type SelectMenuSearch, type SelectOption, TextPrompt } from "../SelectMenu.js";
import { filterSessions } from "../sessionSearch.js";
import { flattenSessionTree, hasAnyLineage } from "../sessionTree.js";
import { SetupWizard } from "../SetupWizard.js";
import { Spinner } from "../Spinner.js";
import { StatusBar } from "../StatusBar.js";
import {
  reclaimablePrompt, initialState, nextAgentMode, reducer, rowKeys, settledCount } from "../state.js";
import { ToolViewer } from "../ToolViewer.js";
import { WelcomeBanner } from "../TranscriptView.js";
import { entryAtScreenY, mergeMeasurements, TranscriptViewport, viewportLayout } from "../TranscriptViewport.js";
import { color, glyph, setTheme, shortPath } from "../theme.js";
import { loadThemePref, registerCustomThemes, saveThemePref, themeLabel } from "../themes.js";
import { AgentDialog, dialogWindow } from "./AgentDialog.js";
import { executeSlashCommand } from "./commandHandlers.js";
import { buildTranscriptEntries, lastFocusable, nextFocusable, runsForKey, scrollToShow } from "./entries.js";
import { activityLabel, type ConnectionInfo, clipNotice, connectionLabel } from "./helpers.js";
import { sandboxStatusNotice } from "./sandboxStatus.js";
import type { AppProps } from "./types.js";
import { matchesBinding } from "../keymap.js";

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
  const pendingGoalRef = React.useRef<Map<string, { objective: string; maxRounds?: number }>>(new Map());
  const activeGoalLoopsRef = React.useRef<Set<string>>(new Set());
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
        const choice = loadReasoningPref(model ?? "", initialSession.getProviderId());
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

 // Record a model-requested goal loop (from `start_goal`). Not started here:
 // Goal loops use explicit next-turn queueing, so we wait for the triggering turn
 // to settle. Returning true tells the tool the host accepted.
  const recordPendingGoal = React.useCallback(
    (sid: string, req: { objective: string; maxRounds?: number }): boolean => {
      pendingGoalRef.current.set(sid, {
        objective: req.objective,
        ...(req.maxRounds ? { maxRounds: req.maxRounds } : {}),
      });
      dispatch({ type: "set-notice", text: `Goal loop requested: ${req.objective}` });
      return true;
    },
    [],
  );

 // On idle: if this session has a pending goal and no loop is already driving,
 // consume it and drive rounds. The loop's own prompts produce more idle
 // events, but `activeGoalLoops` guards re-entry so we drive one loop at a time.
  const maybeStartGoalLoop = React.useCallback(
    (sess: Session): void => {
      const sid = sess.id;
      if (activeGoalLoopsRef.current.has(sid)) return;
      const pending = pendingGoalRef.current.get(sid);
      if (!pending) return;
      pendingGoalRef.current.delete(sid);
      activeGoalLoopsRef.current.add(sid);
      void driveGoalRounds(sess, {
        objective: pending.objective,
        maxRounds: pending.maxRounds,
        // Surface per-round progress into the session event stream so the
        // transcript shows goal rounds (same channel the server uses).
        onCheckpoint: (info) =>
          sess.emitGoalProgress({
            round: info.round,
            status: info.status,
            maxRounds: pending.maxRounds,
            reason: info.reason,
            blockedReason: info.blockedReason,
          }),
      })
        .then((r) => {
          dispatch({
            type: "set-notice",
            text: `Goal ${r.status}${r.reason ? `: ${r.reason}` : ""}`,
          });
        })
        .catch((err: unknown) => {
          dispatch({
            type: "set-notice",
            text: `Goal failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        })
        .finally(() => {
          activeGoalLoopsRef.current.delete(sid);
        });
    },
    [],
  );

 // Custom slash commands discovered from .codepilot/commands/*.md and
 // ~/.codepilot/commands/*.md. Discovered once on mount (and re-discovered
 // when cwd changes). Built-in command names are reserved so custom files
 // can't shadow them.
  const [customCommands, setCustomCommands] = React.useState<SlashCommand[]>([]);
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
  const deleteArmRef = React.useRef<string | null>(null);
  const pickerSearchRef = React.useRef<{
    query: string;
    corpus: Map<string, string>;
    generation: number;
  }>({ query: "", corpus: new Map(), generation: 0 });
  const [selectOverlay, setSelectOverlay] = React.useState<{
    title: string;
    options: SelectOption[];
    current?: string;
    emptyText?: string;
    actions?: readonly SelectAction[];
    search?: SelectMenuSearch;
    onPick: (value: string) => void;
  } | null>(null);
  const [textOverlay, setTextOverlay] = React.useState<{
    title: string;
    placeholder?: string;
    initialValue?: string;
    allowEmptySubmit?: boolean;
    onSubmit: (text: string) => void;
    /** Overrides the default cancel (close) — e.g. to reopen the picker the
     * prompt was launched from. */
    onCancel?: () => void;
  } | null>(null);
  // Slash-command discovery is a plain callback so /reload can re-run it after
  // command files change on disk; the mount effect is the same call once.
  const reloadCustomCommands = React.useCallback(async () => {
    try {
      const { commands, warnings } = await discoverSlashCommands(cwd, {
        reservedNames: BUILTIN_COMMAND_NAMES,
        ...(session.getProjectTrust ? { trusted: session.getProjectTrust().trusted } : {}),
      });
      setCustomCommands(commands);
      if (warnings.length > 0) {
        dispatch({
          type: "set-notice",
          text: `Custom command warnings:\n${warnings.slice(0, 5).join("\n")}`,
        });
      }
    } catch (err) {
 // Discovery is best-effort; don't block the UI on failure.
      setCustomCommands([]);
      dispatch({
        type: "set-notice",
        text: `Custom command discovery failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }, [cwd, session]);
  React.useEffect(() => {
    void reloadCustomCommands();
  }, [reloadCustomCommands]);

 // First-run setup guide: auto-open once when the user has never been shown
 // it (no `onboardedAt` marker in the user config). Completing OR skipping the
 // guide stamps the marker so it never auto-opens again; `/setup` re-runs it.
  React.useEffect(() => {
    try {
      const cfg = session.getConfig() as { onboardedAt?: unknown };
      if (cfg.onboardedAt === undefined || cfg.onboardedAt === null) {
        setShowSetup(true);
      }
    } catch {
  // Config unavailable — skip auto-open rather than block the UI.
    }
  // Run once on mount; re-opening is handled by the `/setup` command.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // One-time notice about the default network policy (domain approval for web
  // tools, proxied bash egress). Skipped when the user already configured
  // sandbox.network / permissions.network; a marker keeps it to one showing.
  React.useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { takeNetworkDefaultsNotice } = await import("@codepilot/core");
        const text = await takeNetworkDefaultsNotice(
          session.getConfig() as Parameters<typeof takeNetworkDefaultsNotice>[0],
        );
        if (text && !cancelled) dispatch({ type: "set-notice", text });
      } catch {
        /* best-effort */
      }
    })();
    return () => {
      cancelled = true;
    };
  // Once per mount, like the setup guide above.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Surface partial or missing OS enforcement once per session. The sandbox
  // can still be useful in partial mode, but the user must not mistake it for
  // full filesystem+network confinement.
  React.useEffect(() => {
    try {
      const status = (session as unknown as { getSandboxStatus?: () => SandboxStatus | null }).getSandboxStatus?.();
      if (!status) return;
      const text = sandboxStatusNotice(status);
      if (text) dispatch({ type: "set-notice", text });
    } catch {
      /* status is informational only */
    }
  }, [session]);

 // Activate a freshly connected provider (reload config, merge, switch model).
 // Shared by the standalone /connect wizard and the first-run setup guide.
  const activateProvider = React.useCallback(
    async (id: string, model: string, notify = false) => {
      try {
        const { loadConfigWithSources } = await import("@codepilot/core");
        const { config } = await loadConfigWithSources(cwd);
        session.mergeProviders(config.providers ?? {});
        await session.setProvider(id, model);
        dispatch({
          type: "set-model",
          model: session.getModel(),
          providerId: session.getProviderId() ?? id,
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
  }, [session]);

 // Merged custom + live MCP prompt slash commands. MCP side is read live each
 // render so prompts/list_changed (manager cache refresh) shows up without a
 // separate invalidation channel; listAllPrompts is in-memory and cheap.
  const takenCustomNames = React.useMemo(
    () => new Set(customCommands.map((c) => c.name.toLowerCase())),
    [customCommands],
  );
  const allCustomCommands = [
    ...customCommands,
    ...listMcpPromptSlashCommands(session.getMcpManager(), {
      takenNames: takenCustomNames,
    }),
  ];

 // Built-ins + custom markdown + live MCP prompts for the `/` autocomplete.
  const commandList = buildCommandList(allCustomCommands);

 // 1. Subscribe to session events. `subscribe` replays the history first
 // (core Session, RemoteSession and the mock all do), which seeds the
 // view after a resume — replaying getEvents here as well showed every
 // earlier message twice.
  // `historyEpoch` bumps after /rewind so the trimmed history is replayed.
  const [historyEpoch, setHistoryEpoch] = React.useState(0);
  React.useEffect(() => {
    return session.subscribe((ev: Event) => {
      dispatch({ type: "event", event: ev });
      if (ev.type === "status" && ev.status === "idle") {
        dispatch({ type: "set-busy", busy: false });
        maybeStartGoalLoop(session);
      }
    });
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
      dispatch({
        type: "permission-pending",
        req: {
          requestId: req.requestId,
          toolName: req.toolName,
          input: req.input,
          reason: req.reason,
          ...(req.preview ? { preview: req.preview } : {}),
          ...(req.networkDomain ? { networkDomain: req.networkDomain } : {}),
        },
      });
    });
  }, [permissionBridge]);

 // 2b. Question bridge: when core calls onAskUser, it pushes a request into
 // the bridge and awaits answers. The UI renders QuestionPrompt and
 // resolves the waiter once every question has an answer.
  React.useEffect(() => {
    return questionBridge.onPending((req) => {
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
  }, [session]);

  const onQuestionDone = React.useCallback(
    (answers: import("@codepilot/core").QuestionAnswers) => {
      const pending = state.question;
      if (pending !== undefined) {
        if (pending.requestId.startsWith("trust:")) {
          const answer = answers.trust;
          const s = session as { setProjectTrust?: (trusted: boolean) => Promise<unknown> };
          if (answer === "Trust project" && typeof s.setProjectTrust === "function") {
            void s.setProjectTrust(true).then(() => {
              refreshTranscript();
              dispatch({ type: "set-notice", text: "Project trusted — resources reloaded." });
            }).catch(() => undefined);
          } else if (answer === "Do not trust" && typeof s.setProjectTrust === "function") {
            void s.setProjectTrust(false).catch(() => undefined);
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

  const applyProvider = React.useCallback(
    async (providerId: string) => {
      try {
        await session.setProvider(providerId);
        const pid = session.getProviderId() ?? providerId;
        dispatch({
          type: "set-model",
          model: session.getModel(),
          providerId: pid,
        });
        dispatch({
          type: "set-notice",
          text: `Provider → ${pid} · ${session.getModel()}`,
        });
      } catch (err: unknown) {
        dispatch({
          type: "set-notice",
          text: `Failed to set provider: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [session],
  );

  const applyPermissionMode = React.useCallback((mode: PermissionMode) => {
    dispatch({ type: "set-mode", mode });
    dispatch({ type: "set-notice", text: `Permission mode: ${mode}` });
  }, []);

  // Apply a named preset: hot-switch BOTH the permission mode and the sandbox
  // mode on the live session via Session.setPreset, then sync the UI's local
  // permission-mode state so the status bar and per-prompt posture match.
  const applyPreset = React.useCallback(
    async (name: PermissionPresetName) => {
      try {
        const out = await (session as unknown as { setPreset?: (n: PermissionPresetName) => { permissionMode: PermissionMode; sandbox: SandboxStatus } | Promise<{ permissionMode: PermissionMode; sandbox: SandboxStatus }> }).setPreset?.(name);
        if (out) {
          dispatch({ type: "set-mode", mode: out.permissionMode });
          dispatch({
            type: "set-notice",
            text: `Preset ${name}: ${out.permissionMode} · sandbox ${out.sandbox.mode}${sandboxStatusNotice(out.sandbox) ? `\n${sandboxStatusNotice(out.sandbox)}` : ""}`,
          });
          return;
        }
      } catch (err) {
        dispatch({ type: "set-notice", text: `Preset failed: ${err instanceof Error ? err.message : String(err)}` });
        return;
      }
      dispatch({ type: "set-notice", text: `Preset ${name} is not available on this session` });
    },
    [session],
  );

  const applyTheme = React.useCallback((name: string) => {
    // Mutates the shared `color` palette in place; the set-notice dispatch
    // below forces a reducer state change so every component re-renders and
    // reads the new colours.
    const applied = setTheme(name);
    saveThemePref(applied);
    dispatch({ type: "set-notice", text: `Theme → ${themeLabel(applied)}` });
  }, []);

  const [editorMode, setEditorMode] = React.useState<EditorMode>(() => loadEditorMode());
  const applyVim = React.useCallback(
    (enabled?: boolean) => {
      const next: EditorMode = (enabled ?? editorMode !== "vim") ? "vim" : "default";
      setEditorMode(next);
      saveEditorMode(next);
      dispatch({
        type: "set-notice",
        text: next === "vim" ? "Vim bindings on — Esc for normal mode, i to insert" : "Vim bindings off",
      });
    },
    [editorMode],
  );

  const applyAgentMode = React.useCallback(
    async (mode: AgentMode) => {
      dispatch({ type: "set-agent-mode", mode });
      dispatch({
        type: "set-notice",
        text: `Collaboration mode → ${mode} (only ${
          mode === "chat"
            ? "safe read tools"
            : mode === "plan"
              ? "read tools + plan"
              : "all tools"
        } are exposed to the model)`,
      });
      try {
        await session.setAgentMode(mode);
      } catch (err: unknown) {
        dispatch({
          type: "set-notice",
          text: `Failed to switch collaboration mode: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [session],
  );

  const runGoal = React.useCallback(
    async (objective: string) => {
      dispatch({ type: "set-notice", text: `Goal started: ${objective}` });
      try {
        if (controller.kind === "remote") {
          dispatch({ type: "set-notice", text: "Goals run in-process only — start the TUI with --local." });
          return;
        }
        const r =
          controller.kind === "mock"
            ? await controller.runGoal({ objective, cwd })
            : await controller.core.runGoal({ objective, cwd });
        dispatch({
          type: "set-notice",
          text: `Goal ${r.status}${r.reason ? `: ${r.reason}` : ""}`,
        });
      } catch (err: unknown) {
        dispatch({
          type: "set-notice",
          text: `Goal failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [controller, cwd],
  );

 /** List ~/.codepilot/sessions — same-cwd first, then the rest (incl. legacy unknown). */
  const loadResumeSessions = React.useCallback(async (): Promise<RichSessionSummary[]> => {
    if (controller.kind === "mock") {
      const ss = await controller.listSessions();
      return ss.map((s) => ({ ...s, messageCount: 0 }));
    }
    const all =
      controller.kind === "remote"
        ? await controller.listSessions()
        : await controller.core.listSessions(); // no cwd filter — read the whole sessions dir
    const here = controller.cwd;
    all.sort((a, b) => {
      const aHere = sameCwd(a.cwd, here) ? 0 : 1;
      const bHere = sameCwd(b.cwd, here) ? 0 : 1;
      if (aHere !== bHere) return aHere - bHere;
      return b.updatedAt - a.updatedAt;
    });
    return all;
  }, [controller]);

 /** Swap the live session for one loaded from disk (in-process /resume). */
  const resumeSessionById = React.useCallback(
    async (id: string) => {
      if (controller.kind === "mock") {
        dispatch({ type: "set-notice", text: "Resume is not available in mock mode." });
        return;
      }
      try {
        let next: Session;
        if (controller.kind === "remote") {
 // Follow the server's live instance — same stream as the web.
          next = await controller.openSession(id);
        } else {
          const core = controller.core;
          const all = await core.listSessions();
          const meta = all.find((s) => s.id === id);
          const resumeCwd =
            meta?.cwd && meta.cwd !== "(unknown)" ? meta.cwd : controller.cwd;
          const config = await core.loadConfig(resumeCwd);
          try {
            next = await core.createSession({
              cwd: resumeCwd,
              config,
              sessionId: id,
              onPermissionRequest: (req) => permissionBridge.waitDecision(req),
              onAskUser: (req) => questionBridge.waitAnswers(req),
              onGoalRequest: (req) => goalBridge.request(id, req),
            });
          } catch (err: unknown) {
            // Another process holds the write lease — attach to its daemon when
            // the lock carries a redirect url (shared multi-client path).
            const { SessionLockedError } = await import("@codepilot/core");
            if (err instanceof SessionLockedError && err.owner.url) {
              const { RemoteSession } = await import("../../remoteSession.js");
              next = (await RemoteSession.connect({
                url: err.owner.url,
                token: err.owner.token,
                cwd: resumeCwd,
                sessionId: id,
                onPermissionRequest: (req) => permissionBridge.waitDecision(req),
                onAskUser: (req) => questionBridge.waitAnswers(req),
              })) as unknown as Session;
            } else if (err instanceof SessionLockedError) {
              next = await core.createSession({
                cwd: resumeCwd,
                config,
                sessionId: id,
                readOnly: true,
                onPermissionRequest: (req) => permissionBridge.waitDecision(req),
                onAskUser: (req) => questionBridge.waitAnswers(req),
                onGoalRequest: (req) => goalBridge.request(id, req),
              });
            } else {
              throw err;
            }
          }
        }
        const prev = session;
        dispatch({ type: "clear" });
        setSession(next);
        dispatch({
          type: "init",
          sessionId: next.id,
          cwd: next.getCwd(),
          model: next.getModel(),
          permissionMode: state.permissionMode,
          agentMode: next.getAgentMode(),
          reasoningEffort: reasoningEffortFromChoice(
            loadReasoningPref(next.getModel(), next.getProviderId()),
          ),
        });
        dispatch({
          type: "set-notice",
          text: `Resumed ${id.slice(0, 8)} · ${shortPath(next.getCwd())}`,
        });
        void prev.dispose().catch(() => undefined);
      } catch (err: unknown) {
        dispatch({
          type: "set-notice",
          text: `Resume failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [controller, permissionBridge, questionBridge, session, state.permissionMode],
  );

  const openSessionPicker = React.useCallback(async (refresh = false) => {
    try {
      const ss = await loadResumeSessions();
      dispatch({ type: "set-sessions", sessions: ss });
      if (ss.length === 0) {
        dispatch({
          type: "set-notice",
          text: "(no saved sessions in ~/.codepilot/sessions)",
        });
        return;
      }
      // Archived sessions sink to the bottom of the flat list — the picker
      // has no section headers, so ordering plus a marker approximates the
      // main-list/archive-section split.
      const ordered = [...ss.filter((s) => !s.archived), ...ss.filter((s) => s.archived)];
      const search = pickerSearchRef.current;
      if (!refresh) {
        search.query = "";
        search.corpus = new Map();
      }
      // A generation token invalidates corpus loads still in flight from a
      // previous picker open.
      const generation = ++search.generation;

      const buildOverlay = (): void => {
        const targets = ordered.map((s) => ({
          ...s,
          title: s.title || s.id.slice(0, 12),
          cwd: s.cwd ?? "",
          corpus: search.corpus.get(s.id) ?? "",
        }));
        const filtered = filterSessions(targets, search.query);
        // Tree grouping applies only to the unfiltered view: fork children
        // nest under parents ordered by subtree activity. A typed query
        // flattens everything into score order — filtering inside a tree
        // would hide the very context that makes a hit meaningful. And when
        // no session carries lineage at all the flat same-cwd ordering rules
        // unchanged.
        const querying = search.query.trim().length > 0;
        let displayRows = filtered.sessions;
        const prefixById = new Map<string, string>();
        if (!querying && hasAnyLineage(ordered)) {
          const treeRows = flattenSessionTree(ordered);
          displayRows = treeRows.map((r) => r.item as (typeof filtered.sessions)[number]);
          for (const r of treeRows) prefixById.set(r.item.id, r.prefix);
        }
        setSelectOverlay({
        title: "/resume",
        current: session.id,
        emptyText: filtered.error
          ? `regex error: ${filtered.error}`
          : search.query
            ? `(no sessions matching "${search.query}")`
            : "(no saved sessions)",
        search: {
          query: search.query,
          placeholder: 'filter — "phrase" exact · re:regex…',
          onQuery: (q) => {
            pickerSearchRef.current.query = q;
            buildOverlay();
          },
        },
        options: displayRows.map((s) => ({
          value: s.id,
          label: (prefixById.get(s.id) ?? "") + (s.title || s.id.slice(0, 12)) + (s.pinned ? " [pinned]" : ""),
          description: [
            s.id.slice(0, 8),
            s.archived ? "[archived]" : "",
            s.cwd && s.cwd !== "(unknown)" ? shortPath(s.cwd) : "?",
            s.model ?? "",
            new Date(s.updatedAt).toLocaleString(),
          ]
            .filter(Boolean)
            .join(" · "),
        })),
        actions: [
          {
            // ctrl+p/n are the menu's emacs-style navigation — pin takes the
            // next free keystroke rather than shadowing cursor movement.
            input: "o",
            ctrl: true,
            hint: "^O pin",
            run: (id) => {
              const row = ss.find((x) => x.id === id);
              const next = !row?.pinned;
              void (async () => {
                try {
                  if (controller.kind === "remote") await controller.setSessionPinned(id, next);
                  else if (controller.kind === "core") await controller.core.setSessionPinned(id, next);
                  else {
                    dispatch({ type: "set-notice", text: "Pin is not available in mock mode" });
                    return;
                  }
                  dispatch({
                    type: "set-notice",
                    text: next
                      ? "Pinned — this session is the workspace's pinned one (any previous pin cleared)"
                      : "Unpinned",
                  });
                } catch (err: unknown) {
                  dispatch({
                    type: "set-notice",
                    text: `Pin failed: ${err instanceof Error ? err.message : String(err)}`,
                  });
                  return;
                }
                setSelectOverlay(null);
                await openSessionPicker(true);
              })();
            },
          },
          {
            input: "a",
            ctrl: true,
            hint: "^A archive",
            run: (id) => {
              const row = ss.find((x) => x.id === id);
              const next = !row?.archived;
              void (async () => {
                try {
                  if (controller.kind === "remote") await controller.setSessionArchived(id, next);
                  else if (controller.kind === "core") await controller.core.setSessionArchived(id, next);
                  else {
                    dispatch({ type: "set-notice", text: "Archive is not available in mock mode" });
                    return;
                  }
                  dispatch({
                    type: "set-notice",
                    text: next ? "Archived — sinks to the bottom of the list" : "Unarchived",
                  });
                } catch (err: unknown) {
                  dispatch({
                    type: "set-notice",
                    text: `Archive failed: ${err instanceof Error ? err.message : String(err)}`,
                  });
                  return;
                }
                setSelectOverlay(null);
                await openSessionPicker(true);
              })();
            },
          },
          {
            input: "r",
            ctrl: true,
            hint: "^R rename",
            run: (id) => {
              const row = ss.find((x) => x.id === id);
              const currentTitle = row?.title || "";
              // The picker and the text prompt share one overlay slot: close
              // the picker for the duration of the input, then reopen it
              // refreshed with the new title.
              setSelectOverlay(null);
              setTextOverlay({
                title: `Rename session — ${currentTitle || id.slice(0, 12)}`,
                placeholder: "new name — submit empty to clear…",
                initialValue: currentTitle || undefined,
                allowEmptySubmit: true,
                onSubmit: (text) => {
                  setTextOverlay(null);
                  void (async () => {
                    try {
                      if (controller.kind === "remote") await controller.renameSession(id, text.trim());
                      else if (controller.kind === "core") {
                        // Renaming the session you are in goes through the live
                        // handle so its in-memory title stays coherent.
                        const live = session as unknown as { setTitle?: (t: string) => Promise<void> };
                        if (id === session.id && live.setTitle) await live.setTitle(text.trim());
                        else await controller.core.renameSession(id, text.trim());
                      } else {
                        dispatch({ type: "set-notice", text: "Rename is not available in mock mode" });
                        return;
                      }
                      dispatch({
                        type: "set-notice",
                        text: text.trim() ? `Renamed to "${text.trim()}"` : "Name cleared — the derived title shows again",
                      });
                    } catch (err: unknown) {
                      dispatch({
                        type: "set-notice",
                        text: `Rename failed: ${err instanceof Error ? err.message : String(err)}`,
                      });
                      return;
                    }
                    await openSessionPicker(true);
                  })();
                },
                onCancel: () => {
                  setTextOverlay(null);
                  void openSessionPicker(true);
                },
              });
            },
          },
          {
            input: "d",
            ctrl: true,
            hint: "^D delete",
            run: (id) => {
              // Two-stage confirm bound to the entry value: the first ^D arms
              // that exact row, and only a second ^D on the same row deletes —
              // moving the cursor in between re-arms instead of misfiring.
              if (deleteArmRef.current !== id) {
                deleteArmRef.current = id;
                const row = ss.find((x) => x.id === id);
                dispatch({
                  type: "set-notice",
                  text: `Press ctrl+d again to permanently delete "${row?.title || id.slice(0, 12)}"`,
                });
                return;
              }
              deleteArmRef.current = null;
              if (id === session.id) {
                dispatch({
                  type: "set-notice",
                  text: "Cannot delete the session you are in — resume another first",
                });
                return;
              }
              void (async () => {
                try {
                  if (controller.kind === "remote") await controller.deleteSession(id);
                  else if (controller.kind === "core") await controller.core.deleteSession(id);
                  else {
                    dispatch({ type: "set-notice", text: "Delete is not available in mock mode" });
                    return;
                  }
                  dispatch({ type: "set-notice", text: "Session deleted" });
                } catch (err: unknown) {
                  dispatch({
                    type: "set-notice",
                    text: `Delete failed: ${err instanceof Error ? err.message : String(err)}`,
                  });
                  return;
                }
                setSelectOverlay(null);
                await openSessionPicker(true);
              })();
            },
          },
        ],
        onPick: (id) => {
          setSelectOverlay(null);
          void resumeSessionById(id);
        },
        });
      };
      buildOverlay();

      // Corpus loads progressively while the picker is already interactive:
      // titles/ids/cwds filter immediately, message text joins when the reads
      // finish. Remote sessions keep metadata-only filtering — transcripts
      // live server-side.
      if (controller.kind === "core") {
        void (async () => {
          const corpus = new Map<string, string>();
          await Promise.all(
            ss.map(async (s) => {
              try {
                const text = await controller.core.readSessionSearchCorpus(s.id);
                if (text) corpus.set(s.id, text);
              } catch {
                /* a session being compacted or deleted mid-read contributes no corpus */
              }
            }),
          );
          if (pickerSearchRef.current.generation !== generation) return;
          pickerSearchRef.current.corpus = corpus;
          // The corpus only affects results once a query is typed; rebuilding
          // unprompted would just flicker the list.
          if (pickerSearchRef.current.query) buildOverlay();
        })();
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const friendly = /transport closed|peer disconnected|peer closed/i.test(msg)
        ? "Lost the connection to the shared server — reconnecting. Try /resume again in a moment."
        : `Failed to list sessions: ${msg}`;
      dispatch({ type: "set-notice", text: friendly });
    }
  }, [loadResumeSessions, resumeSessionById, session.id]);

  const openTreePicker = React.useCallback(async () => {
    // In-session branch navigator: the append-only log is a tree of events,
    // the leaf marks where the next prompt continues. Enter moves the leaf —
    // nothing is deleted; the abandoned continuation stays visible in the tree.
    try {
      const local = session as unknown as {
        getBranchTree?: () => { nodes: Map<string, { id: string; parentId?: string; index: number; event: import("@codepilot/core").Event }> };
        getLeafNodeId?: () => string | undefined;
        getBranchNodes?: () => Promise<{ nodes: import("@codepilot/core").BranchNodeSummary[]; leafId?: string }>;
        branchFrom?: (nodeId: string) => Promise<unknown>;
      };
      let summaries: import("@codepilot/core").BranchNodeSummary[];
      let leafId: string | undefined;
      if (typeof local.getBranchTree === "function") {
        const tree = local.getBranchTree();
        summaries = [...tree.nodes.values()].map((n) =>
          summarizeBranchEvent(n.event, n.id, n.parentId, n.index),
        );
        leafId = typeof local.getLeafNodeId === "function" ? local.getLeafNodeId() : undefined;
      } else if (typeof local.getBranchNodes === "function") {
        const res = await local.getBranchNodes();
        summaries = res.nodes;
        leafId = res.leafId;
      } else {
        dispatch({ type: "set-notice", text: "Branch navigation is unavailable in this session." });
        return;
      }
      if (typeof local.branchFrom !== "function") {
        dispatch({ type: "set-notice", text: "Branch navigation is unavailable in this session." });
        return;
      }
      if (summaries.length === 0) {
        dispatch({ type: "set-notice", text: "No history yet — the tree grows as the session proceeds." });
        return;
      }

      // Descendant counts for the fold affordance, over the unfiltered graph.
      const childrenOf = new Map<string, string[]>();
      for (const s of summaries) {
        if (s.parentId === undefined) continue;
        const list = childrenOf.get(s.parentId) ?? [];
        list.push(s.id);
        childrenOf.set(s.parentId, list);
      }
      const descendantCount = (id: string): number => {
        let count = 0;
        const stack = [...(childrenOf.get(id) ?? [])];
        const seen = new Set<string>();
        while (stack.length > 0) {
          const cur = stack.pop()!;
          if (seen.has(cur)) continue;
          seen.add(cur);
          count += 1;
          stack.push(...(childrenOf.get(cur) ?? []));
        }
        return count;
      };

      const modes: import("@codepilot/core").BranchFilterMode[] = ["default", "no-tools", "user-only", "all"];
      let modeIndex = 0;
      let query = "";
      const folded = new Set<string>();
      const branchFrom = local.branchFrom.bind(session);

      const rebuild = (): void => {
        const rows = buildBranchRows(summaries, {
          leafId,
          mode: modes[modeIndex],
          query,
          foldedIds: folded,
        });
        const options = rows.map((r) => ({
          value: r.id,
          label:
            `${r.prefix}${r.label}` +
            (r.isLeaf ? " ●" : "") +
            (folded.has(r.id) ? `  [+${descendantCount(r.id)} hidden]` : ""),
          description:
            r.category +
            (r.onActivePath ? " · active path" : "") +
            (r.hasChildren && !folded.has(r.id) ? " · tab folds" : ""),
        }));
        setSelectOverlay({
          title: `/tree · ${modes[modeIndex]}`,
          ...(leafId !== undefined ? { current: leafId } : {}),
          emptyText: "(no matching entries)",
          options,
          search: {
            query,
            onQuery: (q) => {
              query = q;
              rebuild();
            },
          },
          actions: [
            {
              input: "f",
              ctrl: true,
              hint: "^F filter",
              run: () => {
                modeIndex = (modeIndex + 1) % modes.length;
                rebuild();
              },
            },
            {
              input: "\t",
              hint: "tab fold",
              run: (value) => {
                const row = rows.find((r) => r.id === value);
                if (!row?.hasChildren) return;
                if (folded.has(value)) folded.delete(value);
                else folded.add(value);
                rebuild();
              },
            },
          ],
          onPick: (nodeId) => {
            setSelectOverlay(null);
            void (async () => {
              try {
                await branchFrom(nodeId);
                refreshTranscript();
                const row = rows.find((r) => r.id === nodeId);
                dispatch({
                  type: "set-notice",
                  text: `Leaf moved — the next prompt branches off: ${row?.label ?? nodeId}`,
                });
              } catch (err: unknown) {
                dispatch({
                  type: "set-notice",
                  text: `Branch failed: ${err instanceof Error ? err.message : String(err)}`,
                });
              }
            })();
          },
        });
      };
      rebuild();
    } catch (err: unknown) {
      dispatch({
        type: "set-notice",
        text: `Failed to load the branch tree: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }, [session, refreshTranscript]);

 // 3. Submit handler.
  const doSubmit = React.useCallback(
    async (text: string, delivery: "auto" | "queue" | "steer" | "interrupt" = "auto") => {
      const taken = new Set(customCommands.map((c) => c.name.toLowerCase()));
      const slash = await executeSlashCommand(text, {
        session,
        controller,
        cwd,
        customCommands: [
          ...customCommands,
          ...listMcpPromptSlashCommands(session.getMcpManager(), { takenNames: taken }),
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
      if (slash !== null) {
        if (slash.kind === "done") return;
        text = slash.text;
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
          const admission = await session.prompt(expandedText, staged.length ? staged : undefined, undefined, { delivery });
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
        await session.prompt(expandedText, staged.length ? staged : undefined, undefined, { delivery });
      } catch (err: unknown) {
        dispatch({
          type: "set-notice",
          text: `Prompt error: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        const stillBusy =
          typeof (session as { isBusy?: () => boolean }).isBusy === "function"
            ? (session as { isBusy: () => boolean }).isBusy()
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
        session.cancel();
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
        await session.dispose();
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

  const welcome = (
    <WelcomeBanner
      version="1.0.0"
      model={state.model}
      providerId={state.providerId}
      cwd={state.cwd}
      agentMode={state.agentMode}
      permissionMode={state.permissionMode}
      connection={connectionLabel(connection)}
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
    const jobs = await session.listBackgroundSubagents();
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
            await session.waitBackgroundSubagent(job.sessionId).catch((err: unknown) => {
              dispatch({ type: "set-notice", text: `Failed to wait for ${job.sessionId}: ${err instanceof Error ? err.message : String(err)}` });
            });
            await refreshTasks();
          }}
          onInterrupt={async (job) => {
            try {
              const interrupted = await Promise.resolve(session.interruptBackgroundSubagent(job.sessionId));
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
            const entries = await session.getToolInvocationLedger();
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
            preview={pendingPerm.preview}
            networkDomain={pendingPerm.networkDomain}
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
              (session.getConfig() as { providers?: Record<string, unknown> }).providers ?? {},
            )}
            providers={
              (session.getConfig() as { providers?: Record<string, unknown> }).providers ?? {}
            }
            hasProvider={
              Object.keys(
                (session.getConfig() as { providers?: Record<string, unknown> }).providers ?? {},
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
              (session.getConfig() as { providers?: Record<string, unknown> }).providers ?? {},
            )}
            providers={
              (session.getConfig() as { providers?: Record<string, unknown> }).providers ?? {}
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
            currentModel={session.getModel()}
            currentProviderId={session.getProviderId()}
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
                  await session.setModel(m.model, m.providerId);
                  recordRecentModel(m.model, m.providerId);
                  await applyReasoningEffort(session, applicable ? effort! : "off");
                  dispatch({
                    type: "set-model",
                    model: session.getModel(),
                    providerId: session.getProviderId() ?? m.providerId,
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
      ) : selectOverlay ? (
        <Box paddingX={1} marginY={1}>
          <SelectMenu
            title={selectOverlay.title}
            options={selectOverlay.options}
            current={selectOverlay.current}
            emptyText={selectOverlay.emptyText}
            actions={selectOverlay.actions}
            search={selectOverlay.search}
            onPick={selectOverlay.onPick}
            onCancel={() => setSelectOverlay(null)}
          />
        </Box>
      ) : textOverlay ? (
        <Box paddingX={1} marginY={1}>
          <TextPrompt
            title={textOverlay.title}
            placeholder={textOverlay.placeholder}
            initialValue={textOverlay.initialValue}
            allowEmptySubmit={textOverlay.allowEmptySubmit}
            onSubmit={textOverlay.onSubmit}
            onCancel={() => {
              if (textOverlay.onCancel) textOverlay.onCancel();
              else setTextOverlay(null);
            }}
          />
        </Box>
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
        statusLineConfig={session.getStatusLineConfig()}
        cwd={cwd}
        version="1.0.0"
        rateLimit={session.getRateLimitSnapshot?.()}
      />
      </Box>
    </Box>
  );
}

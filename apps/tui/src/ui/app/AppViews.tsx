// Full-screen and dock views split out of App.tsx. Each view is a thin
// presentational wrapper over the panels; App keeps navigation/composition.

import { reasoningEffortFromChoice } from "@codepilot/config/reasoningEffort.js";
import type { PermissionResolution } from "@codepilot/core";
import { permissionDeferredWhileTypingCopy } from "@codepilot/ui-kit";
import { Box } from "ink";
import React from "react";
import { t } from "../../i18n.js";
import { VERSION } from "../../version.js";
import { BackgroundTasksPanel } from "../BackgroundTasksPanel.js";
import { ConnectWizard } from "../ConnectWizard.js";
import type { buildCommandList } from "../commands.js";
import { DiffViewer } from "../DiffViewer.js";
import { HelpPanel } from "../HelpPanel.js";
import { InputBox } from "../InputBox.js";
import { InvocationPanel } from "../InvocationPanel.js";
import { ModelPicker } from "../ModelPicker.js";
import { applyReasoningEffort, effortChoicesForModel } from "../modelEffort.js";
import { recordRecentModel } from "../modelRecents.js";
import { PermissionPrompt } from "../PermissionPrompt.js";
import { QuestionPrompt } from "../QuestionPrompt.js";
import { QueueDock } from "../QueueDock.js";
import { loadReasoningPref, reasoningChoiceLabel } from "../reasoningPref.js";
import { SetupWizard } from "../SetupWizard.js";
import { Text } from "../safeText.js";
import type { TuiAction } from "../stateCore.js";
import { ToolViewer } from "../ToolViewer.js";
import { color } from "../theme.js";
import type { AppStateBundle, AppTuiState, AppViewState } from "./AppHooks.js";
import { OverlayHost, type SelectOverlayState, type TextOverlayState } from "./OverlayHost.js";
import type { AppProps } from "./types.js";
import type { useModeAppliers } from "./useModeAppliers.js";
import { countImageTokens } from "./useTurnControl.js";

export function TaskViewerView({
  session,
  jobs,
  width,
  height,
  onClose,
  refreshTasks,
  dispatch,
}: {
  session: AppProps["session"];
  jobs: import("@codepilot/core").BackgroundSubagentJob[];
  width: number;
  height: number;
  onClose: () => void;
  refreshTasks: () => Promise<void>;
  dispatch: React.Dispatch<TuiAction>;
}): React.ReactElement {
  return (
    <Box flexDirection="column" width="100%" height={Math.max(6, height)}>
      <BackgroundTasksPanel
        jobs={jobs}
        width={width}
        height={Math.max(6, height)}
        onClose={onClose}
        onRefresh={refreshTasks}
        onWait={async (job) => {
          await session.subagents.waitBackgroundSubagent(job.sessionId).catch((err: unknown) => {
            dispatch({
              type: "set-notice",
              text: `Failed to wait for ${job.sessionId}: ${err instanceof Error ? err.message : String(err)}`,
            });
          });
          await refreshTasks();
        }}
        onInterrupt={async (job) => {
          try {
            const interrupted = await Promise.resolve(session.subagents.interruptBackgroundSubagent(job.sessionId));
            dispatch({
              type: "set-notice",
              text: interrupted
                ? `Interrupting background sub-agent ${job.sessionId}.`
                : `Background sub-agent ${job.sessionId} is not live or already finished.`,
            });
          } catch (err: unknown) {
            dispatch({
              type: "set-notice",
              text: `Failed to interrupt ${job.sessionId}: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
          await refreshTasks();
        }}
      />
    </Box>
  );
}

export function InvocationViewerView({
  session,
  viewer,
  width,
  height,
  onClose,
  setInvocationViewer,
}: {
  session: AppProps["session"];
  viewer: {
    entries: import("@codepilot/core").ToolInvocationLedgerEntry[];
    args?: string;
  };
  width: number;
  height: number;
  onClose: () => void;
  setInvocationViewer: AppViewState["setInvocationViewer"];
}): React.ReactElement {
  return (
    <Box flexDirection="column" width="100%" height={Math.max(6, height)}>
      <InvocationPanel
        entries={viewer.entries}
        {...(viewer.args !== undefined ? { args: viewer.args } : {})}
        width={width}
        height={Math.max(6, height)}
        onClose={onClose}
        onRefresh={async () => {
          const entries = await session.introspection.getToolInvocationLedger();
          setInvocationViewer((cur) => (cur ? { ...cur, entries } : cur));
        }}
      />
    </Box>
  );
}

export function DiffViewerView({
  viewer,
  width,
  height,
  onClose,
  dispatch,
}: {
  viewer: {
    sections: import("../diffParse.js").DiffFileSection[];
    branch?: string;
    initialPath?: string;
  };
  width: number;
  height: number;
  onClose: () => void;
  dispatch: React.Dispatch<TuiAction>;
}): React.ReactElement {
  return (
    <Box flexDirection="column" width="100%" height={Math.max(6, height)}>
      <DiffViewer
        sections={viewer.sections}
        width={width}
        height={Math.max(6, height)}
        {...(viewer.branch !== undefined ? { branch: viewer.branch } : {})}
        {...(viewer.initialPath !== undefined ? { initialPath: viewer.initialPath } : {})}
        onClose={onClose}
        onAsk={(filePath, diff) => {
          onClose();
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

export function ToolViewerView({
  rows,
  width,
  height,
  onClose,
}: {
  rows: AppTuiState["rows"];
  width: number;
  height: number;
  onClose: () => void;
}): React.ReactElement {
  return (
    <Box flexDirection="column" width="100%" height={Math.max(6, height)}>
      <ToolViewer rows={rows} width={width} height={Math.max(6, height)} onClose={onClose} />
    </Box>
  );
}

export function HelpView({
  width,
  height,
  state,
  onClose,
  dispatch,
}: {
  width: number;
  height: number;
  state: AppTuiState;
  onClose: () => void;
  dispatch: React.Dispatch<TuiAction>;
}): React.ReactElement {
  return (
    <Box flexDirection="column" width="100%" height={Math.max(6, height)} overflow="hidden">
      <HelpPanel
        width={width}
        height={Math.max(6, height)}
        version={VERSION}
        model={state.model}
        onClose={onClose}
        onInsert={(command) => {
          onClose();
          dispatch({ type: "set-input", value: command });
        }}
      />
    </Box>
  );
}

export function PermissionPromptArea({
  pendingPerm,
  session,
  queuedPermissions,
  onPermissionDecide,
}: {
  pendingPerm: NonNullable<AppTuiState["permission"]>;
  session: AppProps["session"];
  queuedPermissions: AppTuiState["queuedPermissions"];
  onPermissionDecide: (resolution: PermissionResolution) => void;
}): React.ReactElement {
  return (
    <Box paddingX={1} marginY={1}>
      <PermissionPrompt
        toolName={pendingPerm.toolName}
        input={pendingPerm.input}
        reason={pendingPerm.reason}
        provenance={pendingPerm.provenance}
        pluginName={pendingPerm.pluginName}
        preview={pendingPerm.preview}
        networkDomain={pendingPerm.networkDomain}
        alwaysProposal={pendingPerm.alwaysProposal}
        sandboxExpand={pendingPerm.sandboxExpand}
        sandboxEscalation={pendingPerm.sandboxEscalation}
        sandboxEscalationScope={pendingPerm.sandboxEscalationScope}
        queued={queuedPermissions}
        onDecide={onPermissionDecide}
        {...(typeof (session as unknown as { explainPermission?: unknown }).explainPermission === "function"
          ? {
              onExplain: () =>
                (
                  session as unknown as {
                    explainPermission: (toolName: string, input: unknown, reason?: string) => Promise<string>;
                  }
                ).explainPermission(pendingPerm.toolName, pendingPerm.input, pendingPerm.reason),
            }
          : {})}
      />
    </Box>
  );
}

export function SetupWizardArea({
  session,
  activateProvider,
  stampOnboarded,
  setShowSetup,
  dispatch,
}: {
  session: AppProps["session"];
  activateProvider: (id: string, model: string, notify?: boolean) => Promise<void>;
  stampOnboarded: () => Promise<void>;
  setShowSetup: React.Dispatch<React.SetStateAction<boolean>>;
  dispatch: React.Dispatch<TuiAction>;
}): React.ReactElement {
  return (
    <Box paddingX={1} marginY={1}>
      <SetupWizard
        existingIds={Object.keys((session.meta.getConfig() as { providers?: Record<string, unknown> }).providers ?? {})}
        providers={(session.meta.getConfig() as { providers?: Record<string, unknown> }).providers ?? {}}
        hasProvider={
          Object.keys(
            (
              session.meta.getConfig() as {
                providers?: Record<string, unknown>;
              }
            ).providers ?? {},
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
  );
}

export function ConnectWizardArea({
  session,
  activateProvider,
  setShowConnect,
  dispatch,
}: {
  session: AppProps["session"];
  activateProvider: (id: string, model: string, notify?: boolean) => Promise<void>;
  setShowConnect: React.Dispatch<React.SetStateAction<boolean>>;
  dispatch: React.Dispatch<TuiAction>;
}): React.ReactElement {
  return (
    <Box paddingX={1} marginY={1}>
      <ConnectWizard
        existingIds={Object.keys((session.meta.getConfig() as { providers?: Record<string, unknown> }).providers ?? {})}
        providers={(session.meta.getConfig() as { providers?: Record<string, unknown> }).providers ?? {}}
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
  );
}

export function ModelPickerArea({
  session,
  modelPickerRows,
  modelPickerEffort,
  setShowModelPicker,
  dispatch,
}: {
  session: AppProps["session"];
  modelPickerRows: import("@codepilot/core").SelectableModel[];
  modelPickerEffort: Record<string, string>;
  setShowModelPicker: React.Dispatch<React.SetStateAction<boolean>>;
  dispatch: React.Dispatch<TuiAction>;
}): React.ReactElement {
  return (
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
                text: choices.length > 0 ? `Model → ${m.providerId}/${m.model} · ${reasoningChoiceLabel(choice)}` : `Model → ${m.providerId}/${m.model}`,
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
  );
}

export function ComposerArea({
  state,
  cwd,
  width,
  commandList,
  editorMode,
  stagedImagesRef,
  pasteImageFromClipboard,
  handlePasteText,
  inputRef,
  dispatch,
  dispatchInteraction,
  doSubmit,
  doCancel,
  takeBackQueued,
}: {
  state: AppTuiState;
  cwd: string;
  width: number;
  commandList: ReturnType<typeof buildCommandList>;
  editorMode: ReturnType<typeof useModeAppliers>["editorMode"];
  stagedImagesRef: AppStateBundle["stagedImagesRef"];
  pasteImageFromClipboard: () => string | null;
  handlePasteText: (content: string) => string | null;
  inputRef: AppStateBundle["inputRef"];
  dispatch: React.Dispatch<TuiAction>;
  dispatchInteraction: AppViewState["dispatchInteraction"];
  doSubmit: (text: string, delivery?: "auto" | "queue" | "steer" | "interrupt") => Promise<void>;
  doCancel: () => void;
  takeBackQueued: () => string | undefined;
}): React.ReactElement {
  return (
    <Box paddingX={1} marginTop={1} flexDirection="column">
      <QueueDock items={state.followUps} width={width} />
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
        placeholder={state.busy ? t("Working… Enter steers · Ctrl+Q queues · Ctrl+X interrupts") : t("Ask anything · / for commands · @ to add files")}
      />
    </Box>
  );
}

interface DockPanelsProps {
  deferPermission: boolean;
  pendingPerm: AppTuiState["permission"];
  pendingQuestion: AppTuiState["question"];
  state: AppTuiState;
  session: AppProps["session"];
  onPermissionDecide: (resolution: PermissionResolution) => void;
  onQuestionDone: (answers: import("@codepilot/core").QuestionAnswers) => void;
  showSetup: boolean;
  showConnect: boolean;
  showModelPicker: boolean;
  modelPickerRows: import("@codepilot/core").SelectableModel[];
  modelPickerEffort: Record<string, string>;
  selectOverlay: SelectOverlayState | null;
  textOverlay: TextOverlayState | null;
  setSelectOverlay: React.Dispatch<React.SetStateAction<SelectOverlayState | null>>;
  setTextOverlay: React.Dispatch<React.SetStateAction<TextOverlayState | null>>;
  activateProvider: (id: string, model: string, notify?: boolean) => Promise<void>;
  stampOnboarded: () => Promise<void>;
  setShowSetup: React.Dispatch<React.SetStateAction<boolean>>;
  setShowConnect: React.Dispatch<React.SetStateAction<boolean>>;
  setShowModelPicker: React.Dispatch<React.SetStateAction<boolean>>;
  dispatch: React.Dispatch<TuiAction>;
  cwd: string;
  size: AppViewState["size"];
  commandList: ReturnType<typeof buildCommandList>;
  editorMode: ReturnType<typeof useModeAppliers>["editorMode"];
  stagedImagesRef: AppStateBundle["stagedImagesRef"];
  pasteImageFromClipboard: () => string | null;
  handlePasteText: (content: string) => string | null;
  inputRef: AppStateBundle["inputRef"];
  dispatchInteraction: AppViewState["dispatchInteraction"];
  doSubmit: (text: string, delivery?: "auto" | "queue" | "steer" | "interrupt") => Promise<void>;
  doCancel: () => void;
  takeBackQueued: () => string | undefined;
}

export function DockPanels(props: DockPanelsProps): React.ReactElement {
  const {
    deferPermission,
    pendingPerm,
    pendingQuestion,
    state,
    session,
    onPermissionDecide,
    onQuestionDone,
    showSetup,
    showConnect,
    showModelPicker,
    modelPickerRows,
    modelPickerEffort,
    selectOverlay,
    textOverlay,
    setSelectOverlay,
    setTextOverlay,
    activateProvider,
    stampOnboarded,
    setShowSetup,
    setShowConnect,
    setShowModelPicker,
    dispatch,
    cwd,
    size,
    commandList,
    editorMode,
    stagedImagesRef,
    pasteImageFromClipboard,
    handlePasteText,
    inputRef,
    dispatchInteraction,
    doSubmit,
    doCancel,
    takeBackQueued,
  } = props;
  if (deferPermission) {
    return (
      <Box paddingX={1} marginY={1}>
        <Text color={color.warn}>{permissionDeferredWhileTypingCopy()}</Text>
      </Box>
    );
  }
  if (pendingPerm !== undefined) {
    return (
      <PermissionPromptArea pendingPerm={pendingPerm} session={session} queuedPermissions={state.queuedPermissions} onPermissionDecide={onPermissionDecide} />
    );
  }
  if (pendingQuestion !== undefined) {
    return (
      <Box paddingX={1} marginY={1}>
        <QuestionPrompt request={pendingQuestion} onDone={onQuestionDone} />
      </Box>
    );
  }
  if (showSetup) {
    return (
      <SetupWizardArea session={session} activateProvider={activateProvider} stampOnboarded={stampOnboarded} setShowSetup={setShowSetup} dispatch={dispatch} />
    );
  }
  if (showConnect) {
    return <ConnectWizardArea session={session} activateProvider={activateProvider} setShowConnect={setShowConnect} dispatch={dispatch} />;
  }
  if (showModelPicker) {
    return (
      <ModelPickerArea
        session={session}
        modelPickerRows={modelPickerRows}
        modelPickerEffort={modelPickerEffort}
        setShowModelPicker={setShowModelPicker}
        dispatch={dispatch}
      />
    );
  }
  if (selectOverlay || textOverlay) {
    return <OverlayHost selectOverlay={selectOverlay} setSelectOverlay={setSelectOverlay} textOverlay={textOverlay} setTextOverlay={setTextOverlay} />;
  }
  return (
    <ComposerArea
      state={state}
      cwd={cwd}
      width={size.cols - 4}
      commandList={commandList}
      editorMode={editorMode}
      stagedImagesRef={stagedImagesRef}
      pasteImageFromClipboard={pasteImageFromClipboard}
      handlePasteText={handlePasteText}
      inputRef={inputRef}
      dispatch={dispatch}
      dispatchInteraction={dispatchInteraction}
      doSubmit={doSubmit}
      doCancel={doCancel}
      takeBackQueued={takeBackQueued}
    />
  );
}

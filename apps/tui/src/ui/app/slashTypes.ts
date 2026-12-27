/**
 * Shared types for slash-command handling. Split from commandHandlers.ts —
 * the registry modules and the dispatcher both import from here.
 */

import type {
  AgentMode,
  BackgroundSubagentJob,
  PermissionMode,
  PermissionPresetName,
  SessionPublic,
  SlashCommand,
  ToolInvocationLedgerEntry,
} from "@codepilot/core";
import type React from "react";
import type { PermissionBridge, QuestionBridge, SessionController } from "../controller.js";
import type { TuiAction, TuiState } from "../state.js";
import type { SelectOption } from "../SelectMenu.js";
import type { DiffFileSection } from "../diffParse.js";

export type SlashCommandDone = { kind: "done" };

export type SlashCommandPrompt = {
  kind: "prompt";
  text: string;
  displayAs?: string;
};

export type SlashCommandOutcome = SlashCommandDone | SlashCommandPrompt;

export interface SelectOverlayState {
  title: string;
  options: SelectOption[];
  current?: string;
  emptyText?: string;
  actions?: readonly import("../SelectMenu.js").SelectAction[];
  onPick: (value: string) => void;
}

export interface TextOverlayState {
  title: string;
  placeholder?: string;
  initialValue?: string;
  allowEmptySubmit?: boolean;
  onSubmit: (text: string) => void;
  onCancel?: () => void;
}
export interface SlashCommandHostPart1 {
  session: SessionPublic;
  controller: SessionController;
  cwd: string;
  customCommands: SlashCommand[];
  state: Pick<TuiState, "permissionMode" | "agentMode" | "plan" | "rows" | "busy" | "model" | "providerId" | "reasoningEffort">;
  dispatch: React.Dispatch<TuiAction>;
  permissionBridge: PermissionBridge;
  questionBridge: QuestionBridge;
  webServerRef: React.MutableRefObject<import("@codepilot/protocol/ws").WebSocketServerHandle | null>;
  setShowConnect: (show: boolean) => void;
  setShowSetup: (show: boolean) => void;
  setModelPickerRows: (rows: import("@codepilot/core").SelectableModel[]) => void;
  setShowModelPicker: (show: boolean) => void;
  setSelectOverlay: (overlay: SelectOverlayState | null) => void;
  setTextOverlay: (overlay: TextOverlayState | null) => void;
  /** Jump the transcript viewport + focus to the entry with this row key. */
  jumpToEntry: (key: string) => boolean;
  /** Last successful `/find` — repeat searches cycle to older matches. */
  findStateRef: React.MutableRefObject<{ query: string; key: string } | null>;
  /** Open the full-screen help panel (/help). */
  setShowHelp: (show: boolean) => void;
  /** Open the /diff review overlay; null closes it. */
  setDiffViewer: (
    viewer: {
      sections: DiffFileSection[];
      branch?: string;
      initialPath?: string;
    } | null,
  ) => void;
}

export interface SlashCommandHostPart2 {
  setInvocationViewer: (viewer: { entries: ToolInvocationLedgerEntry[]; args?: string } | null) => void;
  setTaskViewer: (viewer: { jobs: BackgroundSubagentJob[] } | null) => void;
  setHistoryEpoch: React.Dispatch<React.SetStateAction<number>>;
  setExitPending: (pending: boolean) => void;
  setController: React.Dispatch<React.SetStateAction<SessionController>>;
  setSession: React.Dispatch<React.SetStateAction<SessionPublic>>;
  applyProvider: (providerId: string) => Promise<void>;
  applyPermissionMode: (mode: PermissionMode) => void;
  applyPreset: (name: PermissionPresetName) => void | Promise<void>;
  applyAgentMode: (mode: AgentMode) => Promise<void>;
  applyTheme: (name: string) => void;
  applyVim: (enabled?: boolean) => void;
  openSessionPicker: () => Promise<void>;
  openTreePicker: () => Promise<void>;
  /** Re-run slash-command discovery after files may have changed (/reload). */
  reloadCustomCommands: () => Promise<void>;
  /** Re-render the transcript from the session's current branch path. */
  refreshTranscript: () => void;
  runGoal: (objective: string) => Promise<void>;
  resumeSessionById: (id: string) => Promise<void>;
}

export type SlashCommandHost = SlashCommandHostPart1 & SlashCommandHostPart2;

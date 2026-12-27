// The one place that owns the protocol client and turns UI intents into
// protocol calls. Every layout (web, agent, embedded) renders from the same
// `state` and calls the same actions, so behaviour cannot drift between them.

import type { AgentMode, ImageAttachment, PermissionResolution, PromptFile, QuestionAnswers, ReasoningEffort } from "@codepilot/core";
import { loadPrefs } from "../prefs.js";
import type { CodepilotClient } from "../protocol/client.js";
import type { AppState } from "./reducer.js";
import { useCodepilotActions } from "./useCodepilotActions.js";
import { useCodepilotFoundation } from "./useCodepilotFoundation.js";
import { useCodepilotRuntime } from "./useCodepilotRuntime.js";

export interface WsTarget {
  url: string;
  token: string;
  /** Optional; omit/empty to leave the server on its process cwd until a folder is opened. */
  cwd?: string;
}

export interface BranchNodeInfo {
  id: string;
  parentId?: string;
  index: number;
  type: string;
  label: string;
  current: boolean;
}

export interface Codepilot {
  state: AppState;
  client: CodepilotClient;
  /** Open workspaces remembered in this browser (sessions are scoped per cwd). */
  workspaces: string[];
  connect(target: WsTarget): Promise<void>;
  connectHost(bridge: import("../protocol/bridge.js").HostBridge, cwd: string, clientName: string): Promise<void>;
  disconnect(): Promise<void>;
  /** Focus an already-open workspace (or open it) without dropping the socket. */
  changeCwd(cwd: string): Promise<void>;
  /** Add/focus a workspace folder and bind subsequent sessions to it. */
  openWorkspace(cwd: string, opts?: { holdTranscript?: boolean }): Promise<void>;
  /** Restore last-used model into the picker (no session create). */
  applyPreferredModel(cwd: string): Promise<void>;
  /** Seed the local workspace list without switching the active one. By default
   * merges; pass `replace: true` to make the list EXACTLY `cwds` (used by a
   * remote phone so only the grant-authorized workspaces show, never the
   * localStorage-cached set from a prior local session). */
  seedWorkspaces(cwds: string[], opts?: { replace?: boolean }): void;
  /** Remove a workspace from the open list (does not delete sessions on disk). */
  closeWorkspace(cwd: string): Promise<void>;
  newSession(mode?: AgentMode): Promise<string | undefined>;
  resumeSession(id: string): Promise<void>;
  forkSession(): Promise<void>;
  /** Fork the live session so its history ends right before the given user
   * message, then switch into the copy. */
  forkAtUserMessage(messageId: string, opts?: { before?: boolean }): Promise<boolean>;
  /** Server-side full-text session search (derived index: title/cwd/first
   * message metadata + FTS5-trigram bodies). */
  searchSessions(query: string): Promise<import("@codepilot/core").SessionSummary[]>;
  /** File-edit history undo/redo for the live session; the notice carries the
   * server label of what was restored/deleted. */
  undoFileEdit(): Promise<void>;
  redoFileEdit(): Promise<void>;
  /** In-file branch graph for the active session. */
  getBranchTree(): Promise<BranchNodeInfo[]>;
  /** Move the in-file leaf and reload the projected transcript. */
  branchTo(nodeId: string): Promise<void>;
  refreshSessions(): Promise<void>;
  pinSession(id: string, pinned: boolean): Promise<void>;
  archiveSession(id: string, archived: boolean): Promise<void>;
  send(text: string, images?: ImageAttachment[], files?: PromptFile[], delivery?: "auto" | "queue" | "steer", displayAs?: string): Promise<void>;
  removeFollowUp(id: string): Promise<void>;
  /** In-place edit of a queued follow-up (stays in the queue). */
  updateFollowUp(id: string, text: string): Promise<void>;
  sendFollowUpNow(id: string): Promise<void>; // rejects if the RPC fails
  /** Fresh session in `mode`, then send — the agent app's "new task". */
  startTask(text: string, mode?: AgentMode, images?: ImageAttachment[], files?: PromptFile[]): Promise<void>;
  /** Resend the last user prompt (after an error). */
  retryLast(): Promise<void>;
  cancel(): Promise<void>;
  setMode(mode: AgentMode): Promise<void>;
  /** Switch model (and optionally provider preset) for the current session. */
  setModel(model: string, providerId?: string, reasoningEffort?: ReasoningEffort | null): Promise<void>;
  /** Change this model's intensity only — never re-sends or switches the model.
   * `undefined` drops the override so the model follows the global default. */
  setModelReasoningEffort(choice: import("../reasoningEffort.js").ReasoningEffortChoice | undefined): Promise<void>;
  /** Set the intensity every model without its own override follows. */
  setDefaultReasoningEffort(effort: ReasoningEffort | undefined): Promise<void>;
  decidePermission(resolution: PermissionResolution, requestId?: string): Promise<void>;
  answerQuestion(answers: QuestionAnswers): Promise<void>;
  notify(text?: string): void;
  /** Leave the current session and show the home/empty screen. */
  closeSession(): void;
  /** Page in older transcript events when the user scrolls near the top. */
  loadOlderHistory(): Promise<void>;
}

export function useCodepilot(): Codepilot {
  const bridge = { resumeCurrent: () => {} };
  const foundation = useCodepilotFoundation(bridge);
  const runtime = useCodepilotRuntime(foundation, bridge);
  const actions = useCodepilotActions(foundation, runtime);

  return {
    state: foundation.state,
    client: foundation.client,
    workspaces: foundation.workspaces,
    connect: runtime.connect,
    connectHost: runtime.connectHost,
    disconnect: runtime.disconnect,
    changeCwd: runtime.changeCwd,
    openWorkspace: runtime.openWorkspace,
    applyPreferredModel: runtime.applyPreferredModel,
    seedWorkspaces: runtime.seedWorkspaces,
    closeWorkspace: runtime.closeWorkspace,
    newSession: actions.newSession,
    resumeSession: actions.resumeSession,
    forkSession: actions.forkSession,
    forkAtUserMessage: actions.forkAtUserMessage,
    searchSessions: actions.searchSessions,
    undoFileEdit: actions.undoFileEdit,
    redoFileEdit: actions.redoFileEdit,
    getBranchTree: actions.getBranchTree,
    branchTo: actions.branchTo,
    refreshSessions: foundation.refreshSessions,
    pinSession: actions.pinSession,
    archiveSession: actions.archiveSession,
    send: actions.send,
    removeFollowUp: runtime.removeFollowUp,
    updateFollowUp: runtime.updateFollowUp,
    sendFollowUpNow: runtime.sendFollowUpNow,
    startTask: actions.startTask,
    retryLast: actions.retryLast,
    cancel: actions.cancel,
    setMode: actions.setMode,
    setModel: runtime.setModel,
    setModelReasoningEffort: runtime.setModelReasoningEffort,
    setDefaultReasoningEffort: runtime.setDefaultReasoningEffort,
    decidePermission: runtime.decidePermission,
    answerQuestion: runtime.answerQuestion,
    notify: actions.notify,
    closeSession: actions.closeSession,
    loadOlderHistory: runtime.loadOlderHistory,
  };
}

export { loadPrefs };

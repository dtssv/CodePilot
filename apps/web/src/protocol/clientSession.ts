import type {
  AgentMode,
  Event,
  ImageAttachment,
  PermissionDecision,
  PromptFile,
  QuestionAnswers,
  ReasoningEffort,
  SessionSummary,
  ToolInvocationLedgerEntry,
  BackgroundSubagentJob,
} from "@codepilot/core";
import type { SessionResumeResult } from "@codepilot/protocol";

import type { ClientRpcHost, ContextReport, SandboxStatusInfo } from "./clientTypes.js";

export async function newSession(
  host: ClientRpcHost,
  params: {
    cwd?: string;
    model?: string;
    agentMode?: AgentMode;
    systemPromptExtra?: string;
  },
): Promise<string> {
  const { sessionId } = await host.wire.sessionNew(params);
  return sessionId;
}

/** Current plugin-UI frame mirror for late joiners — frames are transient,
 * so a fresh open seeds from this rather than from history. */
export async function sessionPluginUiState(
  host: ClientRpcHost,
  sessionId: string,
): Promise<
  Array<{
    plugin: string;
    panelId: string;
    frame: import("@codepilot/contracts/pluginUi.js").PluginUiFrame;
  }>
> {
  const res = await host.wire.sessionPluginUiState({ sessionId });
  return res.frames as Array<{
    plugin: string;
    panelId: string;
    frame: import("@codepilot/contracts/pluginUi.js").PluginUiFrame;
  }>;
}

/** Post one declarative plugin-UI interaction event (press / submit). */
export async function sessionPluginUiEvent(
  host: ClientRpcHost,
  sessionId: string,
  plugin: string,
  panelId: string,
  event: import("@codepilot/contracts/pluginUi.js").PluginUiEvent,
): Promise<{ refusal?: string }> {
  const res = await host.wire.sessionPluginUiEvent({
    sessionId,
    plugin,
    panelId,
    event,
  });
  return res.refusal ? { refusal: res.refusal } : {};
}

export async function resumeSession(
  host: ClientRpcHost,
  sessionId: string,
  opts?: { readOnly?: boolean; historyLimit?: number },
): Promise<SessionResumeResult> {
  return host.wire.sessionResume({
    sessionId,
    ...(opts?.readOnly ? { readOnly: true } : {}),
    ...(opts?.historyLimit !== undefined ? { historyLimit: opts.historyLimit } : {}),
  });
}

/** Lazily fetch one offloaded history attachment. */
export async function sessionMedia(host: ClientRpcHost, sessionId: string, mediaId: string): Promise<{ mediaType: string; base64: string } | null> {
  try {
    return await host.wire.sessionMedia({ sessionId, mediaId });
  } catch {
    return null;
  }
}

/** Older history page for a resumed session (`before` from a prior resume). */
export async function sessionHistory(
  host: ClientRpcHost,
  sessionId: string,
  before: number,
  limit?: number,
): Promise<{
  events: Event[];
  historyTruncated: boolean;
  historyBefore?: number;
}> {
  return host.wire.sessionHistory({
    sessionId,
    before,
    ...(limit !== undefined ? { limit } : {}),
  });
}

/** Canonical tool invocation ledger for live or cold sessions. */
export async function sessionIntrospectionInvocationLedger(host: ClientRpcHost, sessionId: string): Promise<{ entries: ToolInvocationLedgerEntry[] }> {
  return host.wire.sessionIntrospectionInvocationLedger({ sessionId });
}

/** Durable/live background sub-agent jobs for the session task center. */
export async function sessionSubagentList(host: ClientRpcHost, sessionId: string): Promise<{ jobs: BackgroundSubagentJob[] }> {
  return host.wire.sessionSubagentsList({ sessionId });
}

export async function sessionSubagentWait(host: ClientRpcHost, sessionId: string, subagentSessionId: string): Promise<{ job: BackgroundSubagentJob | null }> {
  return host.wire.sessionSubagentsWait({ sessionId, subagentSessionId });
}

export async function sessionSubagentInterrupt(
  host: ClientRpcHost,
  sessionId: string,
  subagentSessionId: string,
): Promise<{ interrupted: boolean; job: BackgroundSubagentJob | null }> {
  return host.wire.sessionSubagentsInterrupt({ sessionId, subagentSessionId });
}

/** Manual compaction (`/compact`): summarise now, keep going on the task. */
export async function sessionCompact(host: ClientRpcHost, sessionId: string, focus?: string): Promise<{ ok: true }> {
  return host.wire.sessionCompactionCompact({
    sessionId,
    ...(focus ? { focus } : {}),
  });
}

/** Task boundary (`/clear`): archive context, continue with a clean slate. */
export async function sessionClearContext(host: ClientRpcHost, sessionId: string, reason?: string): Promise<{ cleared: boolean }> {
  return host.wire.sessionCompactionClear({ sessionId, reason });
}

/** Context-window usage report for the live session: totals + a semantic
 * breakdown (system prompt, skills, tool/MCP schemas, conversation,
 * sub-agents). Used by the context-usage panel. */
export async function sessionContextReport(host: ClientRpcHost, sessionId: string): Promise<ContextReport> {
  return host.wire.sessionCompactionReport({ sessionId });
}

export async function sessionUsage(host: ClientRpcHost, sessionId: string) {
  return host.wire.sessionIntrospectionUsage({ sessionId });
}

/** Exact prompt token count via the server's provider count-tokens API,
 * returned when `context.preciseCount: "on-demand"` and the provider supports
 * it; `null` otherwise. Opt-in only — never a hot path. */
export async function sessionContextCountPrecise(host: ClientRpcHost, sessionId: string): Promise<{ inputTokens: number } | null> {
  return host.wire.sessionCompactionCountPrecise({ sessionId });
}

export async function undoSession(host: ClientRpcHost, sessionId: string): Promise<{ restored: string[]; deleted: string[]; label: string }> {
  return host.wire.sessionHistoryUndo({ sessionId });
}

export async function redoSession(host: ClientRpcHost, sessionId: string): Promise<{ restored: string[]; deleted: string[]; label: string }> {
  return host.wire.sessionHistoryRedo({ sessionId });
}

export async function rewindTargets(host: ClientRpcHost, sessionId: string): Promise<Array<{ messageId: string; text: string; ts?: number }>> {
  return host.wire.sessionHistoryRewindTargets({ sessionId });
}

export async function rewindSession(
  host: ClientRpcHost,
  sessionId: string,
  opts?: { messageId?: string; files?: boolean },
): Promise<{
  messageId: string;
  text: string;
  turns: number;
  restored: string[];
  deleted: string[];
}> {
  return host.wire.sessionHistoryRewind({ sessionId, ...opts });
}

export async function gcSessionArtifacts(
  host: ClientRpcHost,
  sessionId: string,
  dryRun?: boolean,
): Promise<{
  removed: number;
  bytesReclaimed: number;
  scanned: number;
  referenced: number;
}> {
  return host.wire.sessionGcArtifacts({ sessionId, dryRun });
}

export async function exportSessionTranscript(
  host: ClientRpcHost,
  sessionId: string,
  format?: "markdown" | "jsonl" | "invocations" | "html",
): Promise<{
  format: "markdown" | "jsonl" | "invocations" | "html";
  body: string;
  suggestedName: string;
}> {
  return host.wire.sessionExport({ sessionId, format });
}

export async function startSessionGoal(
  host: ClientRpcHost,
  sessionId: string,
  objective: string,
  maxRounds?: number,
): Promise<{ accepted: true; running: boolean }> {
  return host.wire.sessionGoal({ sessionId, objective, maxRounds });
}

export async function setPermissionMode(
  host: ClientRpcHost,
  sessionId: string,
  mode: import("@codepilot/core").PermissionMode,
): Promise<{ mode: import("@codepilot/core").PermissionMode }> {
  return host.wire.sessionPermissionsSetMode({ sessionId, mode });
}

export async function setPreset(
  host: ClientRpcHost,
  sessionId: string,
  preset: import("@codepilot/core").PermissionPresetName,
): Promise<{
  preset: import("@codepilot/core").PermissionPresetName;
  permissionMode: import("@codepilot/core").PermissionMode;
  sandbox: SandboxStatusInfo;
}> {
  return host.wire.sessionPermissionsSetPreset({ sessionId, preset });
}

export async function getSandboxStatus(host: ClientRpcHost, sessionId: string): Promise<{ sandbox: SandboxStatusInfo }> {
  return host.wire.sessionSandboxStatus({ sessionId });
}

/** Server-computed session environment composite for the header chip —
 * rendered through the shared ui-kit projection, never assembled locally. */
export async function getEnvironment(host: ClientRpcHost, sessionId: string): Promise<import("@codepilot/protocol").SessionGetEnvironmentResult> {
  return host.wire.sessionEnvironment({ sessionId });
}

export async function describeSessionHooks(host: ClientRpcHost, sessionId: string): Promise<{ text: string }> {
  return host.wire.sessionIntrospectionDescribeHooks({ sessionId });
}

export async function describeSessionAgents(host: ClientRpcHost, opts?: { sessionId?: string; cwd?: string }): Promise<{ text: string }> {
  return host.wire.sessionIntrospectionDescribeAgents(opts ?? {});
}

export async function listTerminalShells(host: ClientRpcHost): Promise<{
  platform: "darwin" | "linux" | "win32" | "other";
  shells: Array<{ id: string; path: string; label: string }>;
}> {
  return host.wire.terminalListShells({});
}

export async function openTerminal(
  host: ClientRpcHost,
  opts: {
    shell?: string;
    cwd?: string;
    cols?: number;
    rows?: number;
  },
): Promise<{ terminalId: string; shell: string }> {
  return host.wire.terminalOpen(opts);
}

export async function writeTerminal(host: ClientRpcHost, terminalId: string, data: string): Promise<void> {
  await host.wire.terminalWrite({ terminalId, data });
}

export async function resizeTerminal(host: ClientRpcHost, terminalId: string, cols: number, rows: number): Promise<void> {
  await host.wire.terminalResize({ terminalId, cols, rows });
}

export async function closeTerminal(host: ClientRpcHost, terminalId: string): Promise<void> {
  await host.wire.terminalClose({ terminalId });
}

/**
 * List sessions. Pass `cwd` to filter; omit to return every session
 * (client groups them by workspace).
 */
export async function listSessions(host: ClientRpcHost, cwd?: string): Promise<SessionSummary[]> {
  const { sessions } = await host.wire.sessionList(cwd ? { cwd } : {});
  return sessions;
}

/** Server-side session search over the derived index — FTS5-trigram message
 * bodies plus title/cwd/first-message metadata — so a query can find content
 * the client-side title filter never sees. */
export async function searchSessions(host: ClientRpcHost, query: string, cwd?: string): Promise<SessionSummary[]> {
  const { sessions } = await host.wire.sessionSearch({
    query,
    ...(cwd ? { cwd } : {}),
  });
  return sessions;
}

/** Pin / unpin a session (pin is one-per-workspace, enforced server-side). */
export async function pinSession(host: ClientRpcHost, sessionId: string, pinned: boolean): Promise<void> {
  await host.wire.sessionPin({ sessionId, pinned });
}

/** Archive / unarchive a session (archived sessions are hidden by default). */
export async function archiveSession(host: ClientRpcHost, sessionId: string, archived: boolean): Promise<void> {
  await host.wire.sessionArchive({ sessionId, archived });
}

export async function send(
  host: ClientRpcHost,
  sessionId: string,
  text: string,
  images?: ImageAttachment[],
  files?: PromptFile[],
  delivery?: "auto" | "queue" | "steer",
  displayAs?: string,
): Promise<{ delivery: "started" | "queued" | "steered" | "rejected" }> {
  const params: {
    sessionId: string;
    text: string;
    images?: ImageAttachment[];
    files?: PromptFile[];
    delivery?: "auto" | "queue" | "steer";
    displayAs?: string;
  } = {
    sessionId,
    text,
  };
  if (images?.length) params.images = images;
  if (files?.length) params.files = files;
  if (delivery) params.delivery = delivery;
  if (displayAs !== undefined) params.displayAs = displayAs;
  return host.wire.promptSend(params);
}

export async function removeFollowUp(host: ClientRpcHost, sessionId: string, id: string): Promise<void> {
  await host.wire.promptFollowupRemove({ sessionId, id });
}

export async function updateFollowUp(host: ClientRpcHost, sessionId: string, id: string, text: string): Promise<void> {
  await host.wire.promptFollowupUpdate({ sessionId, id, text });
}

export async function sendFollowUpNow(
  host: ClientRpcHost,
  sessionId: string,
  id: string,
): Promise<{
  delivery: "steered" | "started" | "queued" | "rejected" | "missing";
}> {
  return host.wire.promptFollowupSendNow({ sessionId, id });
}

/**
 * Resume the last turn after it ended in an error — re-engage the model where
 * it stopped. `noop` means nothing to resume; the caller should re-send the
 * last prompt.
 */
export async function resumeTurn(host: ClientRpcHost, sessionId: string): Promise<{ delivery: "started" | "queued" | "noop" }> {
  return host.wire.promptResume({ sessionId });
}

export async function cancel(host: ClientRpcHost, sessionId: string): Promise<void> {
  await host.wire.promptCancel({ sessionId });
}

export async function setMode(host: ClientRpcHost, sessionId: string, mode: AgentMode): Promise<void> {
  await host.wire.sessionModesSet({ sessionId, mode });
}

export async function setModel(
  host: ClientRpcHost,
  sessionId: string,
  model: string,
  providerId?: string,
  reasoningEffort?: ReasoningEffort | null,
): Promise<{
  model: string;
  providerId?: string;
  reasoningEffort?: ReasoningEffort;
}> {
  return host.wire.sessionModelsSet({
    sessionId,
    model,
    providerId,
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  });
}

export async function setReasoningEffort(
  host: ClientRpcHost,
  sessionId: string,
  reasoningEffort: ReasoningEffort | null,
): Promise<{ reasoningEffort?: ReasoningEffort }> {
  return host.wire.sessionModelsSetReasoningEffort({
    sessionId,
    reasoningEffort,
  });
}

export async function getEndpoint(
  host: ClientRpcHost,
  sessionId: string,
): Promise<{
  model: string;
  providerId?: string;
  provider?: string;
  baseURL?: string;
  reasoningEffort?: ReasoningEffort;
}> {
  return host.wire.sessionModelsGetEndpoint({ sessionId });
}

export async function fork(host: ClientRpcHost, sessionId: string, atEventIndex?: number): Promise<string> {
  const { sessionId: forked } = await host.wire.sessionHistoryFork({
    sessionId,
    atEventIndex,
  });
  return forked;
}

/** User-message fork points of a live session: event index (the exclusive
 * cutoff `fork` consumes), text preview and the message event id clients use
 * to match a rendered row to its point. */
export async function forkPoints(host: ClientRpcHost, sessionId: string): Promise<Array<{ index: number; text: string; id?: string }>> {
  const { points } = await host.wire.sessionHistoryForkPoints({ sessionId });
  return points;
}

export interface BranchTreeNode {
  id: string;
  parentId?: string;
  index: number;
  type: string;
  label: string;
  current: boolean;
}

export async function branch(host: ClientRpcHost, sessionId: string, nodeId: string): Promise<{ leaf?: string }> {
  return host.wire.sessionHistoryBranch({ sessionId, nodeId });
}

export async function branchTree(host: ClientRpcHost, sessionId: string): Promise<{ leaf?: string; nodes: BranchTreeNode[] }> {
  return host.wire.sessionHistoryBranchTree({ sessionId });
}

export async function respondPermission(host: ClientRpcHost, requestId: string, decision: PermissionDecision | "abort", feedback?: string): Promise<void> {
  // Decline-with-feedback: a deny may carry a correction the model sees as
  // the tool result. Only sent on deny with non-empty text. `abort` = "deny &
  // stop": refuse this call and end the whole prompt/turn.
  const params = decision === "deny" && feedback && feedback.trim().length > 0 ? { requestId, decision, feedback: feedback.trim() } : { requestId, decision };
  await host.wire.permissionRespond(params);
}

/** Persisted permission rules for a scope (repo default). */
export async function listPermissions(
  host: ClientRpcHost,
  sessionId: string,
  scope: "repo" | "user" | "session" = "repo",
): Promise<{
  scope: "repo" | "user" | "session";
  allow: string[];
  ask: string[];
  deny: string[];
  escalation?: string[];
}> {
  return host.wire.permissionsList({ sessionId, scope });
}

/** Persist a permission rule and hot-apply it to the live session. */
export async function addPermission(
  host: ClientRpcHost,
  sessionId: string,
  rule: string,
  effect: "allow" | "ask" | "deny",
  scope: "repo" | "user" = "repo",
): Promise<{ path: string }> {
  return host.wire.permissionsAdd({ sessionId, rule, effect, scope });
}

/** Delete a persisted permission rule and hot-apply the removal. */
export async function removePermission(
  host: ClientRpcHost,
  sessionId: string,
  rule: string,
  effect: "allow" | "ask" | "deny",
  scope: "repo" | "user" = "repo",
): Promise<{ removed: boolean }> {
  return host.wire.permissionsRemove({ sessionId, rule, effect, scope });
}

export async function respondQuestion(host: ClientRpcHost, requestId: string, answers: QuestionAnswers): Promise<void> {
  await host.wire.questionRespond({ requestId, answers });
}

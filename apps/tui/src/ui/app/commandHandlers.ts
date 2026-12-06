/**
 * Slash-command result dispatch (extracted from App doSubmit).
 */
import { writeFile } from "node:fs/promises";
import { invalidateKeybindings } from "../keymap.js";
import { resolve as resolvePath } from "node:path";
import type {
  AgentMode,
  Event,
  PermissionMode,
  PermissionPresetName,
  ReasoningEffort,
  ReasoningEffortChoice,
  Session,
  BackgroundSubagentJob,
  SlashCommand,
  ToolInvocationLedgerEntry,
} from "@codepilot/core";
import {
  setMcpServerEnabledInConfig,
  setMcpServerExposureInConfig,
  setMcpToolExposureInConfig,
  disabledServerNames,
  describeAgents,
  describeHooks,
  describeMcp,
  describeSkills,
  discoverPlugins,
  exportSession,
  shareSessionViaGist,
  formatAgents,
  formatContext,
  formatHooks,
  formatMcp,
  formatSkills,
  reasoningEffortFromChoice,
  reasoningEffortToChoice,
  lastAssistantText,
} from "@codepilot/core";
import type React from "react";

import { isCommand, runCommandWithCustom } from "../commands.js";
import { copyToClipboard } from "../clipboard.js";
import { searchRows } from "../transcriptSearch.js";
import { rowKeys } from "../state.js";
import type { PermissionBridge, QuestionBridge, SessionController } from "../controller.js";
import { applyReasoningEffort, effortChoicesForModel } from "../modelEffort.js";
import { loadRecentModels } from "../modelRecents.js";
import {
  loadDefaultReasoningPref,
  loadReasoningPrefChoice,
  reasoningChoiceLabel,
  saveDefaultReasoningPref,
  saveReasoningPref,
} from "../reasoningPref.js";
import type { SelectOption } from "../SelectMenu.js";
import { parseGitDiff, type DiffFileSection } from "../diffParse.js";
import type { TuiAction, TuiState } from "../state.js";
import { activeTheme, toolFilePaths } from "../theme.js";
import { customThemeLoadErrors, listThemeNames, themeLabel, THEME_NAMES } from "../themes.js";
import { PRESET_OPTIONS } from "./types.js";
import { resolveBranchRows, resolveBookmarks } from "./branchList.js";

export type SlashCommandDone = { kind: "done" };
export type SlashCommandPrompt = { kind: "prompt"; text: string };
/**
 * Paths this turn's file-touching tools wrote, derived from transcript rows
 * after the last user message. Used by `/diff --turn`.
 */
export function turnTouchedPaths(rows: TuiState["rows"]): string[] {
  let lastUser = -1;
  rows.forEach((row, i) => {
    if (row.kind === "user") lastUser = i;
  });
  const out = new Set<string>();
  for (const row of rows.slice(lastUser + 1)) {
    if (row.kind !== "tool") continue;
    if (row.tool.category !== "edit" && row.tool.category !== "write") continue;
    for (const p of toolFilePaths(row.tool.input)) out.add(p);
  }
  return [...out];
}

/** A tool path may be absolute or repo-relative; diff paths are repo-relative. */
export function pathsMatch(toolPath: string, diffPath: string): boolean {
  if (toolPath === diffPath) return true;
  const norm = (p: string): string => p.replace(/^\.\//, "").replace(/^\/+/, "");
  const a = norm(toolPath);
  const b = norm(diffPath);
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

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

/**
 * Apply this model's intensity. `undefined` drops its own entry, so the model
 * follows the global default — and the session is pushed the value now in force
 * rather than being cleared.
 */
async function applyThink(
  host: SlashCommandHost,
  choice: ReasoningEffortChoice | undefined,
): Promise<void> {
  const model = host.state.model;
  if (!model) {
    host.dispatch({ type: "set-notice", text: "No model selected — run /model first" });
    return;
  }
  const effort =
    choice === undefined ? loadDefaultReasoningPref() : reasoningEffortFromChoice(choice);
  try {
    saveReasoningPref(model, host.state.providerId, choice);
    await applyReasoningEffort(host.session, effort ?? "off");
    host.dispatch({
      type: "set-model",
      model,
      providerId: host.state.providerId,
      reasoningEffort: effort,
    });
    host.dispatch({
      type: "set-notice",
      text:
        choice === undefined
          ? `follow default (${reasoningChoiceLabel(effort ?? "off")}) · ${model}`
          : `${reasoningChoiceLabel(choice)} · ${model}`,
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to set thinking intensity: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

/** Set the intensity every model without its own entry follows. */
async function applyThinkDefault(
  host: SlashCommandHost,
  effort: ReasoningEffort | undefined,
): Promise<void> {
  try {
    saveDefaultReasoningPref(effort);
    const model = host.state.model;
    // A model with its own entry keeps it; only the inheriting ones move.
    const override = model ? loadReasoningPrefChoice(model, host.state.providerId) : undefined;
    if (model && override === undefined) {
      await applyReasoningEffort(host.session, effort ?? "off");
      host.dispatch({
        type: "set-model",
        model,
        providerId: host.state.providerId,
        reasoningEffort: effort,
      });
    }
    host.dispatch({
      type: "set-notice",
      text: `default thinking intensity: ${effort ?? "provider default"}`,
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Failed to set default intensity: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

export interface SlashCommandHost {
  session: Session;
  controller: SessionController;
  cwd: string;
  customCommands: SlashCommand[];
  state: Pick<
    TuiState,
    "permissionMode" | "agentMode" | "plan" | "rows" | "busy" | "model" | "providerId" | "reasoningEffort"
  >;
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
    viewer: { sections: DiffFileSection[]; branch?: string; initialPath?: string } | null,
  ) => void;
  setInvocationViewer: (
    viewer: { entries: ToolInvocationLedgerEntry[]; args?: string } | null,
  ) => void;
  setTaskViewer: (viewer: { jobs: BackgroundSubagentJob[] } | null) => void;
  setHistoryEpoch: React.Dispatch<React.SetStateAction<number>>;
  setExitPending: (pending: boolean) => void;
  setController: React.Dispatch<React.SetStateAction<SessionController>>;
  setSession: React.Dispatch<React.SetStateAction<Session>>;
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

export async function executeSlashCommand(
  text: string,
  host: SlashCommandHost,
): Promise<SlashCommandOutcome | null> {
  if (!isCommand(text)) return null;
  const result = runCommandWithCustom(text, { controller: host.controller, cwd: host.cwd }, host.customCommands);
  switch (result.kind) {
    case "noop":
      return { kind: "done" };
            case "system":
              host.dispatch({ type: "set-notice", text: result.text });
              return { kind: "done" };
            case "help":
              host.setShowHelp(true);
              return { kind: "done" };
            case "unknown-command":
              host.dispatch({ type: "set-notice", text: `Unknown command: /${result.name}. Try /help.` });
              return { kind: "done" };
            case "submit-prompt":
              return { kind: "prompt", text: result.text };
            case "user-bash": {
              host.dispatch({ type: "set-notice", text: `Running: ${result.command}` });
              void (async () => {
                try {
                  const session = host.session as unknown as {
                    runUserBash?: (cmd: string, opts?: { excludeFromContext?: boolean }) => Promise<unknown>;
                  };
                  if (typeof session.runUserBash !== "function") {
                    host.dispatch({ type: "set-notice", text: "shell execution unavailable for this session" });
                    return;
                  }
                  await session.runUserBash(result.command, { excludeFromContext: result.excludeFromContext });
                } catch (err: unknown) {
                  host.dispatch({
                    type: "set-notice",
                    text: `! command failed: ${err instanceof Error ? err.message : String(err)}`,
                  });
                }
              })();
              return { kind: "done" };
            }
            case "custom-command": {
   // A custom slash command: send the rendered prompt to the
   // host.session. Apply optional model + allowed-tools overrides for
   // this turn only (turn-scoped override semantics — the host.session clears
   // them in prompt's finally block). MCP prompt commands expand via
   // prompts/get before the turn.
              try {
                let promptText = result.prompt;
                if (result.mcpPrompt) {
                  const { expandMcpPromptCommand } = await import("@codepilot/core");
                  const mcp = host.session.getMcpManager();
                  if (!mcp) {
                    host.dispatch({
                      type: "set-notice",
                      text: `MCP not ready — cannot expand /${result.commandName}`,
                    });
                    return { kind: "done" };
                  }
                  promptText = await expandMcpPromptCommand(
                    {
                      name: result.commandName,
                      description: "",
                      path: "",
                      source: "mcp",
                      body: "",
                      mcpPrompt: result.mcpPrompt,
                    },
                    result.args ?? "",
                    mcp,
                  );
                }
                if (result.model || result.allowedTools) {
                  host.session.setTurnOverrides({
                    model: result.model,
                    allowedTools: result.allowedTools,
                  });
                }
                host.dispatch({ type: "set-busy", busy: true });
                host.dispatch({ type: "set-status", status: "thinking" });
                const overrideNote =
                  result.model && result.allowedTools
                    ? ` (model: ${result.model}, tools: ${result.allowedTools.join(", ")})`
                    : result.model
                      ? ` (model: ${result.model})`
                      : result.allowedTools
                        ? ` (tools: ${result.allowedTools.join(", ")})`
                        : "";
                host.dispatch({
                  type: "set-notice",
                  text: `/${result.commandName}${overrideNote}`,
                });
                await host.session.prompt(promptText);
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: `Custom command failed: ${err instanceof Error ? err.message : String(err)}`,
                });
              } finally {
                host.dispatch({ type: "set-busy", busy: false });
                host.dispatch({ type: "set-status", status: "idle" });
              }
              return { kind: "done" };
            }
            case "connect": {
              host.setShowConnect(true);
              return { kind: "done" };
            }
            case "setup": {
              host.setShowSetup(true);
              return { kind: "done" };
            }
            case "list-models": {
              try {
                const { listSelectableModels } = await import("@codepilot/core");
                const models = listSelectableModels(host.session.getConfig()).filter(
                  (m) => m.kind === "chat",
                );
                if (models.length === 0) {
                  host.dispatch({
                    type: "set-notice",
                    text: "No selectable models — run /connect to add a provider",
                  });
                } else {
                  // Recent picks first as their own group — the provider groups
                  // stay intact below, so nothing leaves its original section.
                  const recents = loadRecentModels();
                  const recentRows: typeof models = [];
                  for (const r of recents) {
                    const hit = models.find((m) => m.model === r.model && (r.providerId === undefined || m.providerId === r.providerId));
                    if (hit) recentRows.push({ ...hit, id: `recent::${hit.id}`, providerLabel: "Recently used" });
                  }
                  host.setModelPickerRows([...recentRows, ...models]);
                  host.setShowModelPicker(true);
                }
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: `Failed to list models: ${err instanceof Error ? err.message : String(err)}`,
                });
              }
              return { kind: "done" };
            }
            case "set-model": {
              try {
                const { resolveModelTarget } = await import("@codepilot/core");
                const resolved = resolveModelTarget(host.session.getConfig(), result.model);
                await host.session.setModel(resolved.model, resolved.providerId);
                const pid = host.session.getProviderId();
                const label = pid ? `${pid}/${host.session.getModel()}` : host.session.getModel();
                host.dispatch({ type: "set-model", model: host.session.getModel(), providerId: pid });
                host.dispatch({ type: "set-notice", text: `Model set to ${label}` });
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: `Failed to set model: ${err instanceof Error ? err.message : String(err)}`,
                });
              }
              return { kind: "done" };
            }
            case "pick-think": {
              const model = host.state.model;
              const choices = model
                ? effortChoicesForModel(host.session, host.state.providerId, model)
                : [];
              if (choices.length === 0) {
                host.dispatch({
                  type: "set-notice",
                  text: model
                    ? `No thinking intensity for ${model}`
                    : "No model selected — run /model first",
                });
                return { kind: "done" };
              }
              // `follow` drops this model's entry so the default takes over; the
              // tiers after it are the model's own.
              const hasOverride =
                loadReasoningPrefChoice(model ?? "", host.state.providerId) !== undefined;
              host.setSelectOverlay({
                title: "/think  (thinking intensity)",
                current: hasOverride
                  ? reasoningEffortToChoice(host.state.reasoningEffort)
                  : "follow",
                options: [
                  {
                    value: "follow",
                    label: "follow default",
                    description: `${reasoningChoiceLabel(
                      loadDefaultReasoningPref() ?? "off",
                    )} unless this model is overridden`,
                  },
                  ...choices.map((c) => ({
                    value: c,
                    label: reasoningChoiceLabel(c),
                    description: c === "off" ? "provider default" : undefined,
                  })),
                ],
                onPick: (choice) => {
                  host.setSelectOverlay(null);
                  void applyThink(
                    host,
                    choice === "follow" ? undefined : (choice as ReasoningEffortChoice),
                  );
                },
              });
              return { kind: "done" };
            }
            case "set-think":
              await applyThink(host, result.choice);
              return { kind: "done" };
            case "set-think-default":
              await applyThinkDefault(host, result.effort);
              return { kind: "done" };
            case "pick-provider": {
              const providers =
                (host.session.getConfig() as { providers?: Record<string, { displayName?: string; model?: string }> })
                  .providers ?? {};
              const options: SelectOption[] = Object.entries(providers).map(([id, p]) => ({
                value: id,
                label: p.displayName ?? id,
                description: p.model ?? id,
              }));
              if (options.length === 0) {
                host.dispatch({
                  type: "set-notice",
                  text: "No providers configured — run /connect first",
                });
                return { kind: "done" };
              }
              host.setSelectOverlay({
                title: "/provider",
                options,
                current: host.session.getProviderId(),
                onPick: (id) => {
                  host.setSelectOverlay(null);
                  void host.applyProvider(id);
                },
              });
              return { kind: "done" };
            }
            case "set-provider": {
              await host.applyProvider(result.providerId);
              return { kind: "done" };
            }
            case "pick-mode": {
              host.setSelectOverlay({
                title: "/mode  (permission)",
                current: host.state.permissionMode,
                options: [
                  { value: "ask", label: "ask", description: "prompt for every tool" },
                  { value: "auto-edit", label: "auto-edit", description: "prompt for writes only" },
                  { value: "yolo", label: "yolo", description: "never prompt" },
                ],
                onPick: (mode) => {
                  host.setSelectOverlay(null);
                  host.applyPermissionMode(mode as "ask" | "auto-edit" | "yolo");
                },
              });
              return { kind: "done" };
            }
            case "set-mode":
              host.applyPermissionMode(result.mode);
              return { kind: "done" };
            case "pick-preset": {
              host.setSelectOverlay({
                title: "/preset  (permission + sandbox)",
                options: PRESET_OPTIONS,
                onPick: (name) => {
                  host.setSelectOverlay(null);
                  void host.applyPreset(name as PermissionPresetName);
                },
              });
              return { kind: "done" };
            }
            case "set-preset":
              void host.applyPreset(result.name);
              return { kind: "done" };
            case "pick-agent": {
              host.setSelectOverlay({
                title: "/agent  (collaboration)",
                current: host.state.agentMode,
                options: [
                  { value: "chat", label: "chat", description: "read-only Q&A" },
                  { value: "plan", label: "plan", description: "read + plan" },
                  { value: "agent", label: "agent", description: "full autonomy" },
                ],
                onPick: (mode) => {
                  host.setSelectOverlay(null);
                  void host.applyAgentMode(mode as AgentMode);
                },
              });
              return { kind: "done" };
            }
            case "set-agent-mode": {
              await host.applyAgentMode(result.mode);
              return { kind: "done" };
            }
            case "pick-theme": {
              host.setSelectOverlay({
                title:
                  "/theme  (colour palette)" +
                  (customThemeLoadErrors().length > 0
                    ? `  — ${customThemeLoadErrors().length} custom file(s) skipped (see stderr)`
                    : ""),
                current: activeTheme,
                options: listThemeNames().map((name) => ({
                  value: name,
                  label: themeLabel(name),
                  description:
                    name === "default"
                      ? "built-in CodePilot palette"
                      : (THEME_NAMES as readonly string[]).includes(name)
                        ? `${name} colours`
                        : "custom — ~/.codepilot/themes",
                })),
                onPick: (name) => {
                  host.setSelectOverlay(null);
                  host.applyTheme(name);
                },
              });
              return { kind: "done" };
            }
            case "set-theme": {
              host.applyTheme(result.name);
              return { kind: "done" };
            }
            case "set-vim": {
              host.applyVim(result.enabled);
              return { kind: "done" };
            }
            case "pick-session": {
              await host.openSessionPicker();
              return { kind: "done" };
            }
            case "pick-goal": {
              host.setTextOverlay({
                title: "/goal",
                placeholder: "Describe the long-running objective…",
                onSubmit: (objective) => {
                  host.setTextOverlay(null);
                  void host.runGoal(objective);
                },
              });
              return { kind: "done" };
            }
            case "show-plan": {
              const plan = host.state.plan;
              host.dispatch({
                type: "set-notice",
                text:
                  plan === undefined
                    ? "(no plan yet)"
                    : plan.map((s, i) => `${i + 1}. [${s.status}] ${s.title}`).join("\n"),
              });
              return { kind: "done" };
            }
            case "retry": {
              const last = [...host.state.rows].reverse().find((r) => r.kind === "user");
              if (last?.kind !== "user" || last.text.trim() === "") {
                host.dispatch({ type: "set-notice", text: "Nothing to retry yet." });
                return { kind: "done" };
              }
              // Prefer resume (no new user bubble). Never fall back to re-sending
              // when the transcript still ends in an error — that duplicates the
              // user message (same bug the web Retry path had).
              const s = host.session as {
                canResumeInterrupted?: () => boolean;
                resumeInterrupted?: () => Promise<"started" | "queued" | "noop">;
                canResumeLastTurn?: () => boolean;
                resumeLastTurn?: () => Promise<"started" | "queued" | "noop">;
              };
              const tail = host.state.rows[host.state.rows.length - 1];
              const canResumeInterrupted =
                typeof s.resumeInterrupted === "function" &&
                typeof s.canResumeInterrupted === "function" &&
                s.canResumeInterrupted();
              if (canResumeInterrupted) {
                host.dispatch({ type: "set-busy", busy: true });
                host.dispatch({ type: "set-status", status: "thinking" });
                try {
                  const r = await s.resumeInterrupted!();
                  if (r !== "noop") return { kind: "done" };
                } catch {
                  host.dispatch({
                    type: "set-notice",
                    text: "Could not resume the interrupted turn.",
                  });
                  return { kind: "done" };
                }
              }
              if (
                typeof s.resumeLastTurn === "function" &&
                (typeof s.canResumeLastTurn !== "function" || s.canResumeLastTurn())
              ) {
                host.dispatch({ type: "set-busy", busy: true });
                host.dispatch({ type: "set-status", status: "thinking" });
                try {
                  const r = await s.resumeLastTurn();
                  if (r !== "noop") return { kind: "done" };
                } catch {
                  host.dispatch({
                    type: "set-notice",
                    text: "Could not resume the last turn.",
                  });
                  return { kind: "done" };
                }
              }
              if (tail?.kind === "error") {
                host.dispatch({
                  type: "set-notice",
                  text: "Resume unavailable for this error. Send a new message to continue.",
                });
                return { kind: "done" };
              }
              return { kind: "prompt", text: last.text };
            }
            case "compact": {
              // Manual compaction, same task. An optional focus tells the
              // summariser what to preserve this run.
              const focus = result.focus;
              host.dispatch({
                type: "set-notice",
                text: focus
                  ? `Compacting conversation (focus: ${focus})…`
                  : "Compacting conversation…",
              });
              try {
                await host.session.compact(focus);
                host.dispatch({ type: "set-notice", text: "Compacted." });
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: `Compaction failed: ${err instanceof Error ? err.message : String(err)}`,
                });
              }
              return { kind: "done" };
            }
            case "list-sessions": {
              await host.openSessionPicker();
              return { kind: "done" };
            }
            case "resume":
              await host.resumeSessionById(result.sessionId);
              return { kind: "done" };
            case "goal":
              await host.runGoal(result.objective);
              return { kind: "done" };
            case "clear": {
              // Archive the model-facing working context (task boundary), then
              // clear the visible log. Without the core call, /clear was purely
              // cosmetic — the model still saw the whole prior transcript.
              let archived = false;
              try {
                archived = await host.session.clearWorkingContext("user ran /clear");
              } catch {
                /* fall back to UI-only clear */
              }
              host.dispatch({ type: "clear" });
              host.dispatch({
                type: "set-notice",
                text: archived
                  ? "Cleared — prior context archived; starting fresh (full transcript kept on disk)."
                  : "Cleared.",
              });
              return { kind: "done" };
            }
            case "show-mcp": {
              try {
                // Unified data surface: local sessions read the in-process
                // manager; remote sessions round-trip to the server hosting
                // the live session (its manager is server-side).
                interface RemoteMcpSurface {
                  mcpRuntime(): Promise<{ summary: import("@codepilot/core").McpSummary; disabled: string[]; configured: string[]; exposure: Record<string, string>; toolExposure: Record<string, Record<string, string>> }>;
                  mcpReconnect(name: string): Promise<void>;
                  mcpToggleLive(name: string, enabled: boolean): Promise<void>;
                  mcpExposureLive(name: string, exposure: string | undefined): Promise<void>;
                  mcpToolExposureLive(name: string, tool: string, exposure: string | undefined): Promise<void>;
                  mcpSignoutLive(name: string): Promise<{ removed: boolean }>;
                }
                const remote: RemoteMcpSurface | null =
                  host.controller.kind === "remote" ? (host.session as unknown as RemoteMcpSurface) : null;
                const manager = remote ? null : host.session.getMcpManager();
                if (!remote && !manager) {
                  host.dispatch({ type: "set-notice", text: formatMcp(describeMcp(null)) });
                  return { kind: "done" };
                }
                const snapshot = async (): Promise<{
                  summary: import("@codepilot/core").McpSummary;
                  disabled: string[];
                  configured: string[];
                  exposure: Record<string, string>;
                  toolExposure: Record<string, Record<string, string>>;
                }> => {
                  if (remote) return await remote.mcpRuntime();
                  const configured =
                    (host.session.getConfig() as { mcpServers?: Record<string, Record<string, Record<string, unknown>>> }).mcpServers ?? {};
                  const exposure: Record<string, string> = {};
                  for (const name of Object.keys(configured)) {
                    const live = manager!.getServerConfig(name)?.exposure ?? configured[name]?.exposure;
                    if (typeof live === "string") exposure[name] = live;
                  }
                  const toolExposure: Record<string, Record<string, string>> = {};
                  for (const name of Object.keys(configured)) {
                    const live = manager!.getServerConfig(name)?.toolExposure ?? configured[name]?.toolExposure;
                    if (live && typeof live === "object") {
                      toolExposure[name] = { ...(live as Record<string, string>) };
                    }
                  }
                  return {
                    summary: describeMcp(manager),
                    disabled: [...disabledServerNames(configured)],
                    configured: Object.keys(configured),
                    exposure,
                    toolExposure,
                  };
                };
                const first = await snapshot();
                if (first.summary.servers.length === 0 && first.summary.errors.length === 0 && first.configured.length === 0) {
                  host.dispatch({ type: "set-notice", text: formatMcp(first.summary) });
                  return { kind: "done" };
                }
                const openMcpPicker = (): void => {
                  void (async () => {
                    const snap = await snapshot();
                    const current = snap.summary;
                    const disabled = new Set(snap.disabled);
                    // Servers needing attention sort first, then alphabetical;
                    // disabled entries trail the list.
                    const seen = new Set(current.servers.map((s) => s.name));
                    const ordered = [...current.servers].sort((a, b) => {
                      if (a.connected !== b.connected) return a.connected ? 1 : -1;
                      return a.name.localeCompare(b.name);
                    });
                    for (const name of [...disabled].sort()) {
                      if (!seen.has(name)) ordered.push({ name, connected: false, tools: 0, resources: 0, prompts: 0 });
                    }
                    host.setSelectOverlay({
                      title: "/mcp  (enter: details · ^R reconnect · ^T on/off · ^E exposure · ^L sign in · ^O sign out)",
                      emptyText: "(no MCP servers configured)",
                      options: ordered.map((s) => {
                        const err = current.errors.find((e) => e.server === s.name);
                        const isDisabled = disabled.has(s.name);
                        return {
                          value: s.name,
                          label: `${isDisabled ? "○" : s.connected ? "✓" : "✗"} ${s.name}${isDisabled ? " [disabled]" : ""}`,
                          description: [
                            `${s.tools} tools`,
                            s.resources ? `${s.resources} resources` : "",
                            s.prompts ? `${s.prompts} prompts` : "",
                            snap.exposure[s.name] ? `exposure: ${snap.exposure[s.name]}` : "",
                            err ? err.message.split("\n")[0]!.slice(0, 60) : "",
                          ]
                            .filter(Boolean)
                            .join(" · "),
                        };
                      }),
                      actions: [
                        {
                          input: "e",
                          ctrl: true,
                          hint: "^E exposure",
                          run: (name) => {
                            host.setSelectOverlay(null);
                            void (async () => {
                              try {
                                // Cycle codemode (default) → direct → hidden.
                                // `deferred` is an alias of codemode here, so
                                // the cycle never lands on it.
                                const cycle = ["codemode", "direct", "hidden"] as const;
                                const cur = (await snapshot()).exposure[name] ?? "codemode";
                                const next = cycle[(cycle.indexOf(cur as never) + 1) % cycle.length];
                                if (remote) {
                                  await remote.mcpExposureLive(name, next === "codemode" ? undefined : next);
                                } else {
                                  const cwd = host.session.getCwd();
                                  await setMcpServerExposureInConfig(cwd, name, next === "codemode" ? undefined : next);
                                  const merged =
                                    (host.session.getConfig() as { mcpServers?: Record<string, Record<string, unknown>> })
                                      .mcpServers ?? {};
                                  const entry = { ...(merged[name] ?? {}) };
                                  if (next === "codemode") delete entry.exposure;
                                  else entry.exposure = next;
                                  await manager!.setServerConfig(name, entry as never);
                                }
                                host.dispatch({ type: "set-notice", text: `${name}: exposure → ${next}` });
                              } catch (err) {
                                host.dispatch({ type: "set-notice", text: `exposure failed: ${err instanceof Error ? err.message : String(err)}` });
                              }
                              openMcpPicker();
                            })();
                          },
                        },
                        {
                          input: "t",
                          ctrl: true,
                          hint: "^T enable/disable",
                          run: (name) => {
                            host.setSelectOverlay(null);
                            void (async () => {
                              try {
                                const nowDisabled = (await snapshot()).disabled.includes(name);
                                const enabling = nowDisabled;
                                if (remote) {
                                  await remote.mcpToggleLive(name, enabling);
                                } else {
                                  const cwd = host.session.getCwd();
                                  await setMcpServerEnabledInConfig(cwd, name, enabling);
                                  const merged =
                                    (host.session.getConfig() as { mcpServers?: Record<string, Record<string, unknown>> })
                                      .mcpServers ?? {};
                                  if (enabling) {
                                    const entry = { ...merged[name] } as Record<string, unknown>;
                                    delete entry.disabled;
                                    await manager!.setServerConfig(name, entry as never);
                                  } else {
                                    await manager!.setServerConfig(name, null);
                                  }
                                }
                                host.dispatch({
                                  type: "set-notice",
                                  text: `${name} ${enabling ? "enabled" : "disabled"} — persisted to config`,
                                });
                              } catch (err: unknown) {
                                host.dispatch({
                                  type: "set-notice",
                                  text: `Toggle failed: ${err instanceof Error ? err.message : String(err)}`,
                                });
                              }
                              openMcpPicker();
                            })();
                          },
                        },
                        {
                          input: "l",
                          ctrl: true,
                          hint: "^L sign in (OAuth)",
                          run: (name) => {
                            host.setSelectOverlay(null);
                            if (remote) {
                              host.dispatch({
                                type: "set-notice",
                                text: "OAuth sign-in for remote sessions: use the desktop/web connector settings",
                              });
                              openMcpPicker();
                              return;
                            }
                            host.dispatch({ type: "set-notice", text: `Starting OAuth for ${name}…` });
                            void (async () => {
                              try {
                                const { authorizeMcpServer } = await import("@codepilot/core");
                                const { spawn: spawnChild } = await import("node:child_process");
                                const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
                                const r = await authorizeMcpServer(name, {
                                  cwd: host.session.getCwd(),
                                  openAuthUrl: (_server, url) => {
                                    const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
                                    spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
                                    host.dispatch({ type: "set-notice", text: `Authorize in browser: ${url}` });
                                  },
                                });
                                host.dispatch({
                                  type: "set-notice",
                                  text: r.authorized ? `${name} authorized` : `${name}: ${r.error ?? "authorization incomplete"}`,
                                });
                                if (r.authorized) await manager!.reconnectServer(name).catch(() => undefined);
                              } catch (err: unknown) {
                                host.dispatch({
                                  type: "set-notice",
                                  text: `OAuth failed: ${err instanceof Error ? err.message : String(err)}`,
                                });
                              }
                              openMcpPicker();
                            })();
                          },
                        },
                        {
                          input: "o",
                          ctrl: true,
                          hint: "^O sign out",
                          run: (name) => {
                            host.setSelectOverlay(null);
                            void (async () => {
                              try {
                                let removed: boolean;
                                if (remote) {
                                  removed = (await remote.mcpSignoutLive(name)).removed;
                                } else {
                                  const { signOutMcpServer } = await import("@codepilot/core");
                                  removed = (await signOutMcpServer(name, { cwd: host.session.getCwd() })).removed;
                                  await manager!.reconnectServer(name).catch(() => undefined);
                                }
                                host.dispatch({
                                  type: "set-notice",
                                  text: removed
                                    ? `Signed out of ${name} — stored credentials deleted`
                                    : `${name}: no stored credentials`,
                                });
                              } catch (err: unknown) {
                                host.dispatch({
                                  type: "set-notice",
                                  text: `Sign-out failed: ${err instanceof Error ? err.message : String(err)}`,
                                });
                              }
                              openMcpPicker();
                            })();
                          },
                        },
                        {
                          input: "r",
                          ctrl: true,
                          hint: "^R reconnect",
                          run: (name) => {
                            host.setSelectOverlay(null);
                            host.dispatch({ type: "set-notice", text: `Reconnecting ${name}…` });
                            void (async () => {
                              if (remote) {
                                await remote.mcpReconnect(name).catch((err: unknown) => {
                                  host.dispatch({
                                    type: "set-notice",
                                    text: `Reconnect failed: ${err instanceof Error ? err.message : String(err)}`,
                                  });
                                });
                              } else {
                                await manager!.reconnectServer(name).catch((err: unknown) => {
                                  host.dispatch({
                                    type: "set-notice",
                                    text: `Reconnect failed: ${err instanceof Error ? err.message : String(err)}`,
                                  });
                                });
                              }
                              // Errors collect inside the manager — read the
                              // outcome back from a fresh snapshot.
                              const after = await snapshot();
                              const failed = after.summary.errors.find((e) => e.server === name);
                              host.dispatch({
                                type: "set-notice",
                                text: failed
                                  ? `${name} still failing: ${failed.message.split("\n")[0]}`
                                  : `${name} reconnected — ${after.summary.servers.find((s) => s.name === name)?.tools ?? 0} tools`,
                              });
                              openMcpPicker();
                            })();
                          },
                        },
                      ],
                      onPick: (name) => {
                        host.setSelectOverlay(null);
                        // Tool-level drill-in: every advertised tool with its
                        // effective reachability. ^E cycles the per-tool
                        // override — none (inherit the server default) through
                        // direct / codemode / hidden and back — persisted to
                        // the defining config file and reconciled live.
                        const openToolPicker = (): void => {
                          void (async () => {
                            const snap = await snapshot();
                            const tools = snap.summary.tools.filter((t) => t.server === name);
                            const serverLevel = snap.exposure[name] ?? "codemode";
                            const overrides = snap.toolExposure[name] ?? {};
                            const { resolveMcpToolExposure } = await import("@codepilot/core");
                            if (tools.length === 0) {
                              const err = snap.summary.errors.find((e) => e.server === name);
                              host.dispatch({
                                type: "set-notice",
                                text: err ? `${name}: ${err.message.split("\n")[0]}` : `${name}: no tools advertised`,
                              });
                              return;
                            }
                            const cycle = [undefined, "direct", "codemode", "hidden"] as const;
                            host.setSelectOverlay({
                              title: `/mcp ${name}  (server default: ${serverLevel} · enter: details · ^E cycle tool override)`,
                              emptyText: "(no tools advertised)",
                              options: tools.map((t) => {
                                const effective = resolveMcpToolExposure(serverLevel as never, overrides as never, t.name);
                                const isOverride = overrides[t.name] !== undefined;
                                return {
                                  value: t.name,
                                  label: `${t.name}`,
                                  description: [
                                    effective,
                                    isOverride ? "override" : "inherited",
                                    t.description ? t.description.slice(0, 60) : "",
                                  ]
                                    .filter(Boolean)
                                    .join(" · "),
                                };
                              }),
                              actions: [
                                {
                                  input: "e",
                                  ctrl: true,
                                  hint: "^E cycle override",
                                  run: (tool) => {
                                    host.setSelectOverlay(null);
                                    void (async () => {
                                      try {
                                        const cur = overrides[tool] as (typeof cycle)[number];
                                        const idx = cycle.indexOf(cur === undefined ? undefined : cur);
                                        const next = cycle[(idx + 1) % cycle.length];
                                        if (remote) {
                                          await remote.mcpToolExposureLive(name, tool, next);
                                        } else {
                                          const cwd = host.session.getCwd();
                                          await setMcpToolExposureInConfig(cwd, name, tool, next);
                                          const merged =
                                            (host.session.getConfig() as { mcpServers?: Record<string, Record<string, unknown>> })
                                              .mcpServers ?? {};
                                          const entry = { ...(merged[name] ?? {}) };
                                          const map = { ...((entry.toolExposure as Record<string, unknown> | undefined) ?? {}) };
                                          if (next === undefined) delete map[tool];
                                          else map[tool] = next;
                                          if (Object.keys(map).length === 0) delete entry.toolExposure;
                                          else entry.toolExposure = map;
                                          await manager!.setServerConfig(name, entry as never);
                                        }
                                        host.dispatch({
                                          type: "set-notice",
                                          text: `${name}/${tool}: ${next ?? `inherit (${serverLevel})`}`,
                                        });
                                      } catch (err) {
                                        host.dispatch({
                                          type: "set-notice",
                                          text: `tool exposure failed: ${err instanceof Error ? err.message : String(err)}`,
                                        });
                                      }
                                      openToolPicker();
                                    })();
                                  },
                                },
                              ],
                              onPick: (tool) => {
                                const t = tools.find((x) => x.name === tool);
                                host.setSelectOverlay(null);
                                host.dispatch({
                                  type: "set-notice",
                                  text: `${name}/${tool}:${t?.description ? `\n  ${t.description}` : " (no description)"}`,
                                });
                                openToolPicker();
                              },
                            });
                          })();
                        };
                        openToolPicker();
                      },
                    });
                  })();
                };
                openMcpPicker();
              } catch (err: unknown) {
                host.dispatch({ type: "set-notice", text: `Failed to query MCP: ${err instanceof Error ? err.message : String(err)}` });
              }
              return { kind: "done" };
            }
            case "show-hooks": {
              try {
                const summary = describeHooks(host.session.getHookEngine());
                host.dispatch({ type: "set-notice", text: formatHooks(summary) });
              } catch (err: unknown) {
                host.dispatch({ type: "set-notice", text: `Failed to query hooks: ${err instanceof Error ? err.message : String(err)}` });
              }
              return { kind: "done" };
            }
            case "show-agents": {
              try {
                const summary = await describeAgents(host.session.getCwd());
                host.dispatch({ type: "set-notice", text: formatAgents(summary) });
              } catch (err: unknown) {
                host.dispatch({ type: "set-notice", text: `Failed to query agents: ${err instanceof Error ? err.message : String(err)}` });
              }
              return { kind: "done" };
            }
            case "show-skills": {
              try {
                const summary = await describeSkills(host.session.getCwd());
                host.dispatch({ type: "set-notice", text: formatSkills(summary) });
              } catch (err: unknown) {
                host.dispatch({ type: "set-notice", text: `Failed to query skills: ${err instanceof Error ? err.message : String(err)}` });
              }
              return { kind: "done" };
            }
            case "show-invocations": {
              try {
                const entries = await host.session.getToolInvocationLedger();
                host.setInvocationViewer({
                  entries,
                  ...(result.args ? { args: result.args } : {}),
                });
              } catch (err: unknown) {
                host.dispatch({ type: "set-notice", text: `Failed to query invocations: ${err instanceof Error ? err.message : String(err)}` });
              }
              return { kind: "done" };
            }
            case "show-tasks": {
              try {
                const jobs = await host.session.listBackgroundSubagents();
                host.setTaskViewer({ jobs });
              } catch (err: unknown) {
                host.dispatch({ type: "set-notice", text: `Failed to query background tasks: ${err instanceof Error ? err.message : String(err)}` });
              }
              return { kind: "done" };
            }
            case "show-context": {
              try {
                const report = host.session.contextReport();
                let text = formatContext(report);
                if (result.precise) {
                  const precise = await host.session.preciseContextCount();
                  text += precise
                    ? `\n  precise (provider count): ${precise.inputTokens.toLocaleString()} tokens`
                    : `\n  precise count unavailable (set context.preciseCount: "on-demand" and use a provider that supports it)`;
                }
                host.dispatch({ type: "set-notice", text });
              } catch (err: unknown) {
                host.dispatch({ type: "set-notice", text: `Failed to query context: ${err instanceof Error ? err.message : String(err)}` });
              }
              return { kind: "done" };
            }
            case "show-cost": {
              const u = host.session.getUsage();
              const cost =
                u.costUSD === undefined
                  ? "unknown (model not in the cost catalog)"
                  : `$${u.costUSD.toFixed(4)}`;
              host.dispatch({
                type: "set-notice",
                text:
                  `Session cost: ${cost}\n` +
                  `  input ${u.input.toLocaleString()} · output ${u.output.toLocaleString()} · ` +
                  `cache read ${u.cacheRead.toLocaleString()} · cache write ${u.cacheWrite.toLocaleString()}`,
              });
              return { kind: "done" };
            }
            case "show-usage": {
              const u = host.session.getUsage();
              const billed = u.input + u.cacheRead + u.cacheWrite;
              const hitRate = billed > 0 ? (u.cacheRead / billed) * 100 : 0;
              const waste = await host.session.getCacheWaste();
              const wasteText =
                waste.wastedTokens > 0
                  ? `${waste.wastedTokens.toLocaleString()} tokens` +
                    (waste.wastedCostUSD > 0 ? ` ($${waste.wastedCostUSD.toFixed(4)})` : "")
                  : "none";
              // Per-cause attribution: the cause is what makes the number
              // actionable — idle expiry suggests keeping the session warm,
              // model switch is expected when the user swaps models, and an
              // unknown cause means prompt-prefix drift worth investigating.
              const causeLabels: Record<string, string> = {
                idle_expiry: "idle expiry (cache TTL elapsed between turns)",
                model_switch: "model switch (different model = different cache)",
                unknown: "unattributed (prompt-prefix drift)",
              };
              const byCause = new Map<string, { tokens: number; cost: number; count: number }>();
              for (const miss of waste.misses) {
                if (miss.cause === "cold_start") continue;
                const cur = byCause.get(miss.cause) ?? { tokens: 0, cost: 0, count: 0 };
                cur.tokens += miss.missedTokens;
                cur.cost += miss.missedCostUSD ?? 0;
                cur.count++;
                byCause.set(miss.cause, cur);
              }
              const causeLines = [...byCause.entries()]
                .sort((a, b) => b[1].tokens - a[1].tokens)
                .map(([cause, agg]) => {
                  const cost = agg.cost > 0 ? ` ($${agg.cost.toFixed(4)})` : "";
                  return `    ${causeLabels[cause] ?? cause}: ${agg.tokens.toLocaleString()} tokens${cost} across ${agg.count} turn(s)`;
                });
              // Surface the worst unattributed break in detail: which prompt-shape
              // field drifted, and which tool schema changed when known.
              const worstUnknown = waste.misses
                .filter((m) => m.cause === "unknown" && (m.breakFields?.length || m.toolBreaks?.length))
                .sort((a, b) => b.missedTokens - a.missedTokens)[0];
              const breakLine = worstUnknown
                ? `\n  worst prefix break: turn ${worstUnknown.turnIndex + 1} — ` +
                  [
                    ...(worstUnknown.breakFields?.length ? [`fields: ${worstUnknown.breakFields.join(", ")}`] : []),
                    ...(worstUnknown.toolBreaks?.length ? [`tools: ${worstUnknown.toolBreaks.join(", ")}`] : []),
                  ].join("; ")
                : "";
              host.dispatch({
                type: "set-notice",
                text:
                  `Session token usage:\n` +
                  `  input ${u.input.toLocaleString()}\n` +
                  `  output ${u.output.toLocaleString()}\n` +
                  `  cache read ${u.cacheRead.toLocaleString()}\n` +
                  `  cache write ${u.cacheWrite.toLocaleString()}\n` +
                  `  cache hit ${hitRate.toFixed(1)}%\n` +
                  `  attributed re-bill ${wasteText}` +
                  (causeLines.length > 0 ? `\n${causeLines.join("\n")}` : "") +
                  breakLine +
                  (waste.expectedRebills > 0
                    ? `\n  expected re-bills (compaction/branch boundaries): ${waste.expectedRebills}`
                    : ""),
              });
              return { kind: "done" };
            }
            case "show-artifacts": {
              const report = await host.session.getBudgetReport();
              if (report.offloadCount === 0) {
                host.dispatch({
                  type: "set-notice",
                  text: "Output budget: no spills — every tool result fit inline.",
                });
                return { kind: "done" };
              }
              const fmtBytes = (n: number) =>
                n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : `${(n / 1024).toFixed(1)} KB`;
              const lines: string[] = [
                `Output budget: ${report.offloadCount} spill(s), ${fmtBytes(report.totalBytes)} moved to artifacts`,
              ];
              for (const share of report.byTool.slice(0, 5)) {
                lines.push(`  ${share.tool}: ${share.count}x, ${fmtBytes(share.bytes)}`);
              }
              const tgt = report.byTarget;
              const parts: string[] = [];
              if (tgt.tool_result.count > 0) parts.push(`tool results ${fmtBytes(tgt.tool_result.bytes)}`);
              if (tgt.tool_call_input.count > 0) parts.push(`tool inputs ${fmtBytes(tgt.tool_call_input.bytes)}`);
              if (tgt.image.count > 0) parts.push(`images ${fmtBytes(tgt.image.bytes)}`);
              if (parts.length > 0) lines.push(`  by kind: ${parts.join(" · ")}`);
              const biggest = report.largest[0];
              if (biggest) {
                lines.push(
                  `  largest: ${fmtBytes(biggest.bytes)}${biggest.tool ? ` from ${biggest.tool}` : ""} — read_artifact ${biggest.artifactRef}`,
                );
              }
              host.dispatch({ type: "set-notice", text: lines.join("\n") });
              return { kind: "done" };
            }
            case "show-tree": {
              await host.openTreePicker();
              return { kind: "done" };
            }
            case "clone": {
              // Clone duplicates the session at its current end — fork with
              // no cutoff — then switches into the copy. The original keeps
              // its own file and stays untouched.
              interface RemoteCloneSurface {
                fork(atEventIndex?: number): Promise<{ sessionId: string }>;
              }
              const remoteClone: RemoteCloneSurface | null =
                host.controller.kind === "remote" ? (host.session as unknown as RemoteCloneSurface) : null;
              void (async () => {
                try {
                  let newId: string;
                  if (remoteClone) {
                    newId = (await remoteClone.fork()).sessionId;
                  } else {
                    const forked = await (host.session as unknown as {
                      fork(atEventIndex?: number): Promise<{ id: string }>;
                    }).fork();
                    newId = forked.id;
                  }
                  host.dispatch({ type: "set-notice", text: "Cloned — switching to the copy." });
                  await host.resumeSessionById(newId);
                } catch (err: unknown) {
                  host.dispatch({
                    type: "set-notice",
                    text: `Clone failed: ${err instanceof Error ? err.message : String(err)}`,
                  });
                }
              })();
              return { kind: "done" };
            }
            case "fork": {
              // Fork the session at a chosen user message: the picker lists
              // user messages newest-first, the fork inherits everything
              // before the picked index, and the session switches into the
              // new copy — the original stays untouched.
              interface RemoteForkSurface {
                forkPoints(): Promise<{ points: Array<{ index: number; text: string }> }>;
                fork(atEventIndex?: number): Promise<{ sessionId: string }>;
              }
              const remoteFork: RemoteForkSurface | null =
                host.controller.kind === "remote" ? (host.session as unknown as RemoteForkSurface) : null;
              void (async () => {
                try {
                  let points: Array<{ index: number; text: string }>;
                  if (remoteFork) {
                    points = (await remoteFork.forkPoints()).points;
                  } else {
                    const events = host.session.getEvents();
                    points = [];
                    for (let i = 0; i < events.length; i++) {
                      const e = events[i]!;
                      if (e.type !== "message" || (e as { role?: string }).role !== "user") continue;
                      const content = (e as { content?: unknown }).content;
                      if (!Array.isArray(content)) continue;
                      const text = content
                        .filter((c): c is { type: "text"; text: string } => (c as { type?: string }).type === "text")
                        .map((c) => c.text)
                        .join("\n")
                        .trim();
                      if (text) points.push({ index: i, text: text.slice(0, 120) });
                    }
                  }
                  if (points.length === 0) {
                    host.dispatch({ type: "set-notice", text: "No user messages to fork from yet." });
                    return;
                  }
                  const ordered = [...points].reverse();
                  host.setSelectOverlay({
                    title: "/fork  (pick the message to fork before — the original session is untouched)",
                    emptyText: "(no user messages)",
                    options: ordered.map((pt, i) => ({
                      value: String(pt.index),
                      label: `${i === 0 ? "●" : "○"} ${pt.text.split("\n")[0]!.slice(0, 80)}`,
                      description: `event #${pt.index}`,
                    })),
                    onPick: (value) => {
                      host.setSelectOverlay(null);
                      void (async () => {
                        try {
                          const idx = Number(value);
                          let newId: string;
                          if (remoteFork) {
                            newId = (await remoteFork.fork(idx)).sessionId;
                          } else {
                            const forked = await (host.session as unknown as {
                              fork(atEventIndex?: number): Promise<{ id: string }>;
                            }).fork(idx);
                            newId = forked.id;
                          }
                          host.dispatch({ type: "set-notice", text: `Forked — switching to the new session.` });
                          await host.resumeSessionById(newId);
                        } catch (err: unknown) {
                          host.dispatch({
                            type: "set-notice",
                            text: `Fork failed: ${err instanceof Error ? err.message : String(err)}`,
                          });
                        }
                      })();
                    },
                  });
                } catch (err: unknown) {
                  host.dispatch({
                    type: "set-notice",
                    text: `Fork failed: ${err instanceof Error ? err.message : String(err)}`,
                  });
                }
              })();
              return { kind: "done" };
            }
            case "login": {
              // Subscription sign-in: GitHub Copilot is the OAuth device-flow
              // provider today; the flow shows the short user code, opens the
              // verification page, and polls in the background — the notice
              // reports the outcome, no modal blocks the session.
              interface RemoteAuthSurface {
                copilotAuthStart(): Promise<{ state: string; userCode?: string; verificationUri?: string; error?: string }>;
                copilotAuthStatus(): Promise<{ state: string; userCode?: string; verificationUri?: string; error?: string }>;
              }
              const remoteAuth: RemoteAuthSurface | null =
                host.controller.kind === "remote" ? (host.session as unknown as RemoteAuthSurface) : null;
              const runCopilotLogin = () => {
              host.dispatch({ type: "set-notice", text: "Starting GitHub sign-in…" });
              void (async () => {
                const openBrowser = async (url: string) => {
                  const { spawn: spawnChild } = await import("node:child_process");
                  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
                  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
                  spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
                };
                try {
                  if (remoteAuth) {
                    const snap = await remoteAuth.copilotAuthStart();
                    if (snap.state === "error") {
                      host.dispatch({ type: "set-notice", text: `Sign-in failed: ${snap.error ?? "unknown error"}` });
                      return;
                    }
                    if (snap.verificationUri) void openBrowser(snap.verificationUri);
                    host.dispatch({
                      type: "set-notice",
                      text: `GitHub sign-in: enter code ${snap.userCode ?? "?"} at ${snap.verificationUri ?? "the verification page"}`,
                    });
                    // Poll until the background flow settles.
                    for (;;) {
                      await new Promise((r) => setTimeout(r, 1500));
                      const s = await remoteAuth.copilotAuthStatus();
                      if (s.state === "authorized") {
                        host.dispatch({ type: "set-notice", text: "Signed in — credential saved. Pick a model with /provider." });
                        return;
                      }
                      if (s.state === "error") {
                        host.dispatch({ type: "set-notice", text: `Sign-in failed: ${s.error ?? "unknown error"}` });
                        return;
                      }
                      if (s.state === "idle") return; // cancelled elsewhere
                    }
                  } else {
                    const { startCopilotDeviceFlow, pollCopilotDeviceFlow, persistProviderApiKey } = await import("@codepilot/core");
                    const code = await startCopilotDeviceFlow();
                    void openBrowser(code.verificationUri);
                    host.dispatch({
                      type: "set-notice",
                      text: `GitHub sign-in: enter code ${code.userCode} at ${code.verificationUri}`,
                    });
                    const token = await pollCopilotDeviceFlow(code, {});
                    await persistProviderApiKey("copilot", token.accessToken);
                    host.dispatch({ type: "set-notice", text: "Signed in — credential saved. Pick a model with /provider." });
                  }
                } catch (err: unknown) {
                  host.dispatch({
                    type: "set-notice",
                    text: `Sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
                  });
                }
              })();
              };
              // Browser PKCE sign-in: the loopback server catches the redirect;
              // the flow is local-only because the browser must open here.
              const runChatGptLogin = () => {
                if (host.controller.kind === "remote") {
                  host.dispatch({
                    type: "set-notice",
                    text: "ChatGPT sign-in needs a browser on this machine — run /login in a local session.",
                  });
                  return;
                }
                host.dispatch({ type: "set-notice", text: "Starting ChatGPT sign-in…" });
                void (async () => {
                  // The pasted redirect URL races the loopback callback —
                  // the fallback when the browser cannot reach the loopback
                  // server. The paste overlay is terminal UI, so the promise
                  // wiring lives here and core only races the two inputs.
                  let resolvePaste: ((text: string) => void) | undefined;
                  const manualCode = new Promise<string>((resolve) => {
                    resolvePaste = resolve;
                  });
                  // Never resolve on its own: if the user never pastes, only
                  // the loopback path can win the race.
                  manualCode.catch(() => undefined);
                  const controller = new AbortController();
                  let overlayOpen = false;
                  const closePasteOverlay = () => {
                    if (overlayOpen) {
                      overlayOpen = false;
                      host.setTextOverlay(null);
                    }
                  };
                  try {
                    const core = await import("@codepilot/core");
                    const credential = await core.loginChatGpt({
                      deviceId: core.loadOrCreateDeviceId(),
                      signal: controller.signal,
                      manualCode,
                      onAuthUrl: (url) => {
                        void (async () => {
                          const { spawn: spawnChild } = await import("node:child_process");
                          const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
                          const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
                          spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
                        })();
                        host.dispatch({
                          type: "set-notice",
                          text: "Complete sign-in in your browser — or paste the final redirect URL",
                        });
                        overlayOpen = true;
                        host.setTextOverlay({
                          title: "ChatGPT sign-in — paste the final redirect URL (Esc to cancel)",
                          placeholder: "http://127.0.0.1:1455/auth/callback?code=…",
                          onSubmit: (text) => {
                            closePasteOverlay();
                            resolvePaste?.(text);
                          },
                          onCancel: () => {
                            overlayOpen = false;
                            controller.abort();
                          },
                        });
                      },
                    });
                    closePasteOverlay();
                    core.saveChatGptCredential(credential);
                    await core.persistProviderApiKey("openai", credential.access);
                    host.dispatch({
                      type: "set-notice",
                      text: "Signed in with ChatGPT — credential saved. Pick a model with /provider.",
                    });
                  } catch (err: unknown) {
                    closePasteOverlay();
                    host.dispatch({
                      type: "set-notice",
                      text: `ChatGPT sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
                    });
                  }
                })();
              };
              // Device codes can be entered on any machine, so remote sessions
              // run the same flow through the daemon — the browser opens on
              // the user's own machine either way.
              interface RemoteDeviceAuthSurface {
                deviceAuthStart(providerId: string): Promise<{ state: string; userCode?: string; verificationUri?: string; error?: string }>;
                deviceAuthStatus(providerId: string): Promise<{ state: string; userCode?: string; verificationUri?: string; error?: string }>;
              }
              const runRemoteDeviceLogin = (providerId: string, label: string) => {
                const surf = host.session as unknown as RemoteDeviceAuthSurface;
                host.dispatch({ type: "set-notice", text: `Starting ${label} sign-in…` });
                void (async () => {
                  try {
                    const snap = await surf.deviceAuthStart(providerId);
                    if (snap.state === "error") {
                      host.dispatch({ type: "set-notice", text: `Sign-in failed: ${snap.error ?? "unknown error"}` });
                      return;
                    }
                    if (snap.verificationUri) {
                      void (async () => {
                        const { spawn: spawnChild } = await import("node:child_process");
                        const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
                        const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", snap.verificationUri!] : [snap.verificationUri!];
                        spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
                      })();
                    }
                    host.dispatch({
                      type: "set-notice",
                      text: `${label} sign-in: enter code ${snap.userCode ?? "?"} at ${snap.verificationUri ?? "the verification page"}`,
                    });
                    for (;;) {
                      await new Promise((r) => setTimeout(r, 1500));
                      const s = await surf.deviceAuthStatus(providerId);
                      if (s.state === "authorized") {
                        host.dispatch({ type: "set-notice", text: `Signed in with ${label} — credential saved. Pick a model with /provider.` });
                        return;
                      }
                      if (s.state === "error") {
                        host.dispatch({ type: "set-notice", text: `Sign-in failed: ${s.error ?? "unknown error"}` });
                        return;
                      }
                      if (s.state === "idle") return; // cancelled elsewhere
                    }
                  } catch (err: unknown) {
                    host.dispatch({
                      type: "set-notice",
                      text: `Sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
                    });
                  }
                })();
              };
              // Kimi uses the same device-code shape as Copilot: show the
              // short code, open the verification page, poll in background.
              const runKimiLogin = () => {
                if (host.controller.kind === "remote") {
                  runRemoteDeviceLogin("kimi", "Kimi");
                  return;
                }
                host.dispatch({ type: "set-notice", text: "Starting Kimi sign-in…" });
                void (async () => {
                  try {
                    const core = await import("@codepilot/core");
                    const device = await core.startKimiDeviceAuthorization();
                    void (async () => {
                      const { spawn: spawnChild } = await import("node:child_process");
                      const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
                      const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", device.verificationUriComplete] : [device.verificationUriComplete];
                      spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
                    })();
                    host.dispatch({
                      type: "set-notice",
                      text: `Kimi sign-in: enter code ${device.userCode} at ${device.verificationUri}`,
                    });
                    const credential = await core.pollKimiDeviceAuthorization(device);
                    core.saveKimiCredential(credential);
                    await core.persistProviderApiKey("kimi", credential.access);
                    host.dispatch({
                      type: "set-notice",
                      text: "Signed in with Kimi — credential saved. Pick a model with /provider.",
                    });
                  } catch (err: unknown) {
                    host.dispatch({
                      type: "set-notice",
                      text: `Kimi sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
                    });
                  }
                })();
              };
              // xAI uses the same device-code shape as Kimi and Copilot.
              const runXaiLogin = () => {
                if (host.controller.kind === "remote") {
                  runRemoteDeviceLogin("xai", "xAI");
                  return;
                }
                host.dispatch({ type: "set-notice", text: "Starting xAI sign-in…" });
                void (async () => {
                  try {
                    const core = await import("@codepilot/core");
                    const device = await core.startXaiDeviceAuthorization();
                    const target = device.verificationUriComplete ?? device.verificationUri;
                    void (async () => {
                      const { spawn: spawnChild } = await import("node:child_process");
                      const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "rundll32" : "xdg-open";
                      const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", target] : [target];
                      spawnChild(opener, args, { detached: true, stdio: "ignore" }).unref();
                    })();
                    host.dispatch({
                      type: "set-notice",
                      text: `xAI sign-in: enter code ${device.userCode} at ${device.verificationUri}`,
                    });
                    const credential = await core.pollXaiDeviceAuthorization(device);
                    core.saveXaiCredential(credential);
                    await core.persistProviderApiKey("xai", credential.access);
                    host.dispatch({
                      type: "set-notice",
                      text: "Signed in with xAI — credential saved. Pick a model with /provider.",
                    });
                  } catch (err: unknown) {
                    host.dispatch({
                      type: "set-notice",
                      text: `xAI sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
                    });
                  }
                })();
              };
              // Bare /login picks the subscription provider; the flows run in
              // the background and report through the notice surface.
              host.setSelectOverlay({
                title: "/login  (pick a subscription provider)",
                emptyText: "(no providers)",
                options: [
                  { value: "copilot", label: "GitHub Copilot", description: "device-code sign-in" },
                  { value: "chatgpt", label: "ChatGPT (OpenAI subscription)", description: "browser sign-in" },
                  { value: "kimi", label: "Kimi Code (subscription)", description: "device-code sign-in" },
                  { value: "xai", label: "xAI (SuperGrok / X Premium)", description: "device-code sign-in" },
                ],
                onPick: (value) => {
                  host.setSelectOverlay(null);
                  if (value === "chatgpt") runChatGptLogin();
                  else if (value === "kimi") runKimiLogin();
                  else if (value === "xai") runXaiLogin();
                  else runCopilotLogin();
                },
              });
              return { kind: "done" };
            }
            case "logout": {
              // Remove the stored subscription credential; the rest of the
              // provider preset (model choices) survives. Truthful no-op when
              // never signed in.
              interface RemoteLogoutSurface {
                providerLogout(providerId: string): Promise<{ removed: boolean }>;
              }
              const remoteOut: RemoteLogoutSurface | null =
                host.controller.kind === "remote" ? (host.session as unknown as RemoteLogoutSurface) : null;
              const runCopilotLogout = async () => {
                const removed = remoteOut
                  ? (await remoteOut.providerLogout("copilot")).removed
                  : await (await import("@codepilot/core")).clearProviderCredential("copilot");
                host.dispatch({
                  type: "set-notice",
                  text: removed
                    ? "Signed out of GitHub Copilot — credential removed from this machine"
                    : "No stored credential for GitHub Copilot",
                });
              };
              // ChatGPT sign-out strips the preset key and deletes the stored
              // OAuth bundle (refresh token included) — the subscription is
              // fully detached, not just the current access token.
              const runChatGptLogout = async () => {
                const core = await import("@codepilot/core");
                const bundleRemoved = await core.clearChatGptCredential();
                const keyRemoved = remoteOut
                  ? (await remoteOut.providerLogout("openai")).removed
                  : await core.clearProviderCredential("openai");
                host.dispatch({
                  type: "set-notice",
                  text: bundleRemoved || keyRemoved
                    ? "Signed out of ChatGPT — credential removed from this machine"
                    : "No stored credential for ChatGPT",
                });
              };
              const runKimiLogout = async () => {
                const core = await import("@codepilot/core");
                const bundleRemoved = await core.clearKimiCredential();
                const keyRemoved = remoteOut
                  ? (await remoteOut.providerLogout("kimi")).removed
                  : await core.clearProviderCredential("kimi");
                host.dispatch({
                  type: "set-notice",
                  text: bundleRemoved || keyRemoved
                    ? "Signed out of Kimi — credential removed from this machine"
                    : "No stored credential for Kimi",
                });
              };
              const runXaiLogout = async () => {
                const core = await import("@codepilot/core");
                const bundleRemoved = await core.clearXaiCredential();
                const keyRemoved = remoteOut
                  ? (await remoteOut.providerLogout("xai")).removed
                  : await core.clearProviderCredential("xai");
                host.dispatch({
                  type: "set-notice",
                  text: bundleRemoved || keyRemoved
                    ? "Signed out of xAI — credential removed from this machine"
                    : "No stored credential for xAI",
                });
              };
              host.setSelectOverlay({
                title: "/logout  (pick a subscription provider)",
                emptyText: "(no providers)",
                options: [
                  { value: "copilot", label: "GitHub Copilot", description: "remove device-flow credential" },
                  { value: "chatgpt", label: "ChatGPT (OpenAI subscription)", description: "remove OAuth credential" },
                  { value: "kimi", label: "Kimi Code (subscription)", description: "remove device-flow credential" },
                  { value: "xai", label: "xAI (SuperGrok / X Premium)", description: "remove device-flow credential" },
                ],
                onPick: (value) => {
                  host.setSelectOverlay(null);
                  void (async () => {
                    try {
                      if (value === "chatgpt") await runChatGptLogout();
                      else if (value === "kimi") await runKimiLogout();
                      else if (value === "xai") await runXaiLogout();
                      else await runCopilotLogout();
                    } catch (err: unknown) {
                      host.dispatch({
                        type: "set-notice",
                        text: `Sign-out failed: ${err instanceof Error ? err.message : String(err)}`,
                      });
                    }
                  })();
                },
              });
              return { kind: "done" };
            }
            case "reload": {
              // Session-side resources (skills, agents, MCP servers) reconcile in
              // core; terminal-side resources (keybindings, custom slash commands)
              // re-resolve here. Both surfaces reload together so external edits
              // take effect with one command.
              const reloadable = host.session as unknown as { reload?: () => Promise<{
                skills: number; agents: number;
                mcpStarted: string[]; mcpStopped: string[]; mcpRestarted: string[];
                runtimeNote?: string;
              }> };
              if (typeof reloadable.reload !== "function") {
                host.dispatch({ type: "set-notice", text: "Reload is unavailable in this session." });
                return { kind: "done" };
              }
              try {
                const report = await reloadable.reload();
                invalidateKeybindings();
                await host.reloadCustomCommands();
                const mcpBits = [
                  report.mcpStarted.length > 0 ? `started ${report.mcpStarted.join(", ")}` : "",
                  report.mcpStopped.length > 0 ? `stopped ${report.mcpStopped.join(", ")}` : "",
                  report.mcpRestarted.length > 0 ? `restarted ${report.mcpRestarted.join(", ")}` : "",
                ].filter(Boolean).join("; ");
                host.dispatch({
                  type: "set-notice",
                  text: `Reloaded: ${report.skills} skills, ${report.agents} agents` +
                    (mcpBits ? ` · MCP ${mcpBits}` : " · MCP unchanged") +
                    (report.runtimeNote ? ` · ${report.runtimeNote}` : "") +
                    ` · keybindings + commands re-resolved`,
                });
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: `Reload failed: ${err instanceof Error ? err.message : String(err)}`,
                });
              }
              return { kind: "done" };
            }
            case "show-diff": {
              // The session prop is typed as core Session but is a RemoteSession
              // at runtime; git RPCs live on the remote wrapper.
              const git = host.session as unknown as {
                gitDiff?: (cwd?: string, path?: string, staged?: boolean) => Promise<{ diff: string; truncated?: boolean }>;
                gitStatus?: (cwd?: string) => Promise<{ branch: string; files: { path: string; status: string }[] }>;
              };
              if (typeof git.gitDiff !== "function") {
                host.dispatch({ type: "set-notice", text: "Git diff is unavailable in this session." });
                return { kind: "done" };
              }
              try {
                const [diffRes, status] = await Promise.all([
                  git.gitDiff(host.cwd, undefined, result.staged === true),
                  typeof git.gitStatus === "function" ? git.gitStatus(host.cwd).catch(() => undefined) : Promise.resolve(undefined),
                ]);
                let sections = parseGitDiff(diffRes.diff);
                // --turn: filter to the files this turn's edit/write tools
                // touched (everything after the last user message row). The
                // transcript is the source of truth — no core round-trip.
                if (result.turn === true) {
                  const touched = turnTouchedPaths(host.state.rows);
                  sections = sections.filter((s) => touched.some((t) => pathsMatch(t, s.path)));
                  if (sections.length === 0) {
                    host.dispatch({ type: "set-notice", text: "No uncommitted changes in files this turn touched." });
                    return { kind: "done" };
                  }
                }
                if (sections.length === 0) {
                  host.dispatch({
                    type: "set-notice",
                    text: result.staged === true ? "No staged changes." : "No uncommitted changes in the working tree.",
                  });
                  return { kind: "done" };
                }
                host.setDiffViewer({
                  sections,
                  ...(status?.branch !== undefined ? { branch: status.branch } : {}),
                  ...(result.path !== undefined ? { initialPath: result.path } : {}),
                });
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: `git diff unavailable: ${err instanceof Error ? err.message : String(err)}`,
                });
              }
              return { kind: "done" };
            }
            case "branch": {
              const s = host.session as {
                branchFrom?: (nodeId: string) => Promise<void>;
              };
              if (typeof s.branchFrom !== "function") {
                host.dispatch({
                  type: "set-notice",
                  text: "In-file branching is not available on this session.",
                });
                return { kind: "done" };
              }
              const listing = await resolveBranchRows(host.session);
              if (listing === null) {
                host.dispatch({
                  type: "set-notice",
                  text: "In-file branching is not available on this session.",
                });
                return { kind: "done" };
              }
              const rows = listing.rows;
              const render = (r: { text: string; label?: string }, n: number): string =>
                `${n}.${r.label ? ` [${r.label}]` : ""} ${r.text}`;
              if (result.index === undefined) {
                host.dispatch({
                  type: "set-notice",
                  text:
                    rows.map((r, i) => render(r, i + 1)).join("\n") +
                    "\nUse /branch <n> to move the leaf to that node.",
                });
                return { kind: "done" };
              }
              const target = rows[result.index - 1];
              if (!target) {
                host.dispatch({ type: "set-notice", text: "No such branch node." });
                return { kind: "done" };
              }
              try {
                await s.branchFrom(target.id);
                host.refreshTranscript();
                host.dispatch({
                  type: "set-notice",
                  text: `Leaf moved to ${target.text}.`,
                });
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: `Branch failed: ${err instanceof Error ? err.message : String(err)}`,
                });
              }
              return { kind: "done" };
            }
            case "label": {
              const s = host.session as {
                setLabel?: (nodeId: string, label?: string) => Promise<void>;
              };
              if (typeof s.setLabel !== "function") {
                host.dispatch({
                  type: "set-notice",
                  text: "Labels are not available on this session.",
                });
                return { kind: "done" };
              }
              // Bare form: list every bookmarked node.
              if (result.index === undefined && result.text === undefined) {
                const marks = await resolveBookmarks(host.session);
                if (marks === null) {
                  host.dispatch({ type: "set-notice", text: "Labels are not available on this session." });
                  return { kind: "done" };
                }
                host.dispatch({
                  type: "set-notice",
                  text:
                    marks.length === 0
                      ? "No bookmarks. Use /label <text> to bookmark here, or /label <n> <text> for a recent node."
                      : marks.map((m) => `• ${m.label}`).join("\n"),
                });
                return { kind: "done" };
              }
              const listing = await resolveBranchRows(host.session);
              if (listing === null) {
                host.dispatch({ type: "set-notice", text: "Labels are not available on this session." });
                return { kind: "done" };
              }
              // Numeric form targets the same recent-node numbering /branch shows.
              let nodeId: string | undefined;
              if (result.index !== undefined) {
                nodeId = listing.rows[result.index - 1]?.id;
                if (!nodeId) {
                  host.dispatch({ type: "set-notice", text: "No such branch node." });
                  return { kind: "done" };
                }
              } else {
                nodeId = listing.leafId;
                if (!nodeId) {
                  host.dispatch({ type: "set-notice", text: "No current leaf to bookmark." });
                  return { kind: "done" };
                }
              }
              try {
                await s.setLabel(nodeId, result.text);
                host.dispatch({
                  type: "set-notice",
                  text: result.text ? `Bookmarked: ${result.text}` : "Bookmark cleared.",
                });
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: `Label failed: ${err instanceof Error ? err.message : String(err)}`,
                });
              }
              return { kind: "done" };
            }
            case "trust": {
              const s = host.session as {
                getProjectTrust?: () => Promise<{ trusted: boolean; undecided: boolean; resourcesPresent: boolean }> | { trusted: boolean; undecided: boolean; resourcesPresent: boolean };
                setProjectTrust?: (trusted: boolean) => Promise<void>;
              };
              if (typeof s.setProjectTrust !== "function") {
                host.dispatch({ type: "set-notice", text: "Project trust is not available on this session." });
                return { kind: "done" };
              }
              try {
                const before = typeof s.getProjectTrust === "function" ? await s.getProjectTrust() : undefined;
                if (before && !before.resourcesPresent) {
                  host.dispatch({
                    type: "set-notice",
                    text: "This project carries no trust-gated resources — nothing to decide.",
                  });
                  return { kind: "done" };
                }
                const grant = result.revoke !== true;
                await s.setProjectTrust(grant);
                host.dispatch({
                  type: "set-notice",
                  text: grant
                    ? "Project trusted. Config, MCP servers, skills and workspace instructions reloaded."
                    : "Trust revoked. Project resources unloaded on reload.",
                });
                host.refreshTranscript();
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: `Trust failed: ${err instanceof Error ? err.message : String(err)}`,
                });
              }
              return { kind: "done" };
            }
            case "show-plugins": {
              try {
                const plugins = await discoverPlugins(host.session.getCwd());
                if (plugins.size === 0) {
                  host.dispatch({ type: "set-notice", text: "No plugins installed. Install with: codepilot plugin install <git-url>. Plugins live in ~/.codepilot/plugins/." });
                } else {
                  const lines: string[] = [`Plugins (${plugins.size}):`];
                  for (const p of plugins.values()) {
                    lines.push(`  ${p.manifest.name} v${p.manifest.version} [${p.source}]`);
                    lines.push(`    ${p.manifest.description}`);
                  }
                  host.dispatch({ type: "set-notice", text: lines.join("\n") });
                }
              } catch (err: unknown) {
                host.dispatch({ type: "set-notice", text: `Failed to query plugins: ${err instanceof Error ? err.message : String(err)}` });
              }
              return { kind: "done" };
            }
            case "undo": {
              try {
                if (typeof host.session.undo !== "function") {
                  host.dispatch({ type: "set-notice", text: "Undo is only available for local sessions." });
                  return { kind: "done" };
                }
                const r = await host.session.undo();
                host.dispatch({
                  type: "set-notice",
                  text: `Undid ${r.label}: restored ${r.restored.length}, deleted ${r.deleted.length}. (MCP/remote side effects are not undone.)`,
                });
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: err instanceof Error ? err.message : String(err),
                });
              }
              return { kind: "done" };
            }
            case "redo": {
              try {
                if (typeof host.session.redo !== "function") {
                  host.dispatch({ type: "set-notice", text: "Redo is only available for local sessions." });
                  return { kind: "done" };
                }
                const r = await host.session.redo();
                host.dispatch({
                  type: "set-notice",
                  text: `Redid ${r.label}: restored ${r.restored.length}, deleted ${r.deleted.length}. (MCP/remote side effects are not replayed.)`,
                });
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: err instanceof Error ? err.message : String(err),
                });
              }
              return { kind: "done" };
            }
            case "rewind": {
              try {
                if (typeof host.session.rewindConversation !== "function") {
                  host.dispatch({ type: "set-notice", text: "Rewind is only available for local sessions." });
                  return { kind: "done" };
                }
                const performRewind = async (messageId: string): Promise<void> => {
                  const r = await host.session.rewindConversation!(messageId, { files: result.files });
                  host.dispatch({ type: "clear" });
                  host.setHistoryEpoch((n) => n + 1);
                  const files = result.files ? ` Files: restored ${r.restored.length}, deleted ${r.deleted.length}.` : "";
                  host.dispatch({
                    type: "set-notice",
                    text: `Rewound ${r.turns} prompt(s) to "${r.text.slice(0, 60)}".${files}`,
                  });
                  // The point of rewinding is usually to rephrase the prompt
                  // that went wrong — seed it back into the composer.
                  if (r.text.trim() !== "") host.dispatch({ type: "set-input", value: r.text });
                };
                const targets = host.session.rewindTargets();
                // count 0 = bare /rewind: the user remembers *which prompt* went
                // wrong, not how many back it was — show the checkpoint picker.
                if (result.count === 0) {
                  if (targets.length === 0) {
                    host.dispatch({ type: "set-notice", text: "Nothing to rewind." });
                    return { kind: "done" };
                  }
                  const recent = targets.slice(-20);
                  host.setSelectOverlay({
                    title: result.files
                      ? "Rewind to before which prompt? (code + messages)"
                      : "Rewind to before which prompt? (messages only)",
                    emptyText: "Nothing to rewind.",
                    options: recent
                      .map((t, i) => {
                        const back = targets.length - (targets.length - recent.length) - i;
                        const when = t.ts ? new Date(t.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
                        return {
                          value: t.messageId,
                          label: `${back}. ${t.text.replace(/\s+/g, " ").trim().slice(0, 70)}`,
                          description: when,
                        };
                      })
                      .reverse(),
                    onPick: (messageId) => {
                      void performRewind(messageId).catch((err: unknown) => {
                        host.dispatch({
                          type: "set-notice",
                          text: err instanceof Error ? err.message : String(err),
                        });
                      });
                    },
                  });
                  return { kind: "done" };
                }
                const target = targets[targets.length - result.count];
                if (!target) {
                  host.dispatch({ type: "set-notice", text: "Nothing to rewind." });
                  return { kind: "done" };
                }
                await performRewind(target.messageId);
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: err instanceof Error ? err.message : String(err),
                });
              }
              return { kind: "done" };
            }
            case "init": {
              try {
                const { initProjectGuidance } = await import("@codepilot/core");
                const r = await initProjectGuidance(host.cwd, { force: result.force });
                host.dispatch({
                  type: "set-notice",
                  text: r.skipped
                    ? `Already exists: ${r.path} (pass --force to overwrite)`
                    : `Wrote ${r.path} — review and commit so future sessions inherit it.`,
                });
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: err instanceof Error ? err.message : String(err),
                });
              }
              return { kind: "done" };
            }
            case "remote-qr": {
              try {
                const { mintRemotePairing } = await import("@codepilot/core");
                let serveUrl =
                  process.env.CODEPILOT_SERVE_URL ?? "http://127.0.0.1:18765";
                try {
                  const { readLiveServeInfo } = await import("@codepilot/protocol/serve-info");
                  const live = await readLiveServeInfo();
                  if (live?.host && live.port) {
                    serveUrl = `http://${live.host}:${live.port}`;
                  }
                } catch {
                  /* optional: use default / env */
                }
                const minted = await mintRemotePairing({
                  serveUrl,
                  cwd: host.cwd,
                  sessionId: host.session.id,
                });
                host.dispatch({
                  type: "set-notice",
                  text:
                    `One-time remote QR (expires soon, single use):\n` +
                    `${minted.qrPayload}\n` +
                    `Code: ${minted.code}\n` +
                    `Open on phone once. Do not screenshot/share; revoke via Extensions if leaked.`,
                });
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: err instanceof Error ? err.message : String(err),
                });
              }
              return { kind: "done" };
            }
            case "open-web": {
              try {
                const [{ readLiveServeInfo }, agentApp] = await Promise.all([
                  import("@codepilot/protocol/serve-info"),
                  import("@codepilot/protocol/agent-app"),
                ]);
                const { webPageUrl, openBrowser, detectWebRoot } = agentApp;
  
                // 1) A serve is already live (the default attached TUI, or one we
                //    started earlier): just point the browser at it. The browser
                //    and TUI share the same server host.session.
                const live = await readLiveServeInfo();
                if (live) {
                  openBrowser(webPageUrl(live.host, live.port, live.token || undefined));
                  host.dispatch({
                    type: "set-notice",
                    text: `Opening the web UI (${live.host}:${live.port}) — it shares this session.`,
                  });
                  return { kind: "done" };
                }
  
                // 2) In-process (--local) engine: no serve exists. Start one in
                //    this process (serving the SPA), advertise it via serve.json,
                //    then promote this TUI to a remote client that resumes the
                //    SAME host.session id — so the TUI and the browser follow one live
                //    host.session on the new serve.
                if (host.controller.kind !== "core") {
                  host.dispatch({
                    type: "set-notice",
                    text: "Cannot open the web UI from this backend (no serve and not an in-process engine).",
                  });
                  return { kind: "done" };
                }
                const [{ startWebSocketServer }, { writeServeInfo }] =
                  await Promise.all([
                    import("@codepilot/protocol/ws"),
                    import("@codepilot/protocol/serve-info"),
                  ]);
                const webRoot = detectWebRoot();
                const handle = await startWebSocketServer({
                  host: "127.0.0.1",
                  port: 18765,
                  staticRoot: webRoot,
                  defaultCwd: host.cwd,
                });
                const version = host.controller.core.CORE_VERSION ?? "0.0.0";
                await writeServeInfo({
                  url: handle.url,
                  token: handle.token ?? "",
                  pid: process.pid,
                  host: handle.host,
                  port: handle.port,
                  startedAt: new Date().toISOString(),
                  version,
                });
                host.webServerRef.current = handle;
  
                // Re-attach this TUI as a remote client resuming the current
                // host.session id, and swap the host.controller so later commands use the
                // serve too.
                const { RemoteSession } = await import("../../remoteSession.js");
                const remote = await RemoteSession.connect({
                  url: handle.url,
                  token: handle.token || undefined,
                  cwd: host.cwd,
                  sessionId: host.session.id,
                  onPermissionRequest: (req) => host.permissionBridge.waitDecision(req),
                  onAskUser: (req) => host.questionBridge.waitAnswers(req),
                  onPromptResolved: (kind, requestId) =>
                    kind === "permission"
                      ? host.permissionBridge.dismiss(requestId)
                      : host.questionBridge.dismiss(requestId),
                });
                const prev = host.session;
                let current = remote;
                const nextController: SessionController = {
                  kind: "remote",
                  cwd: host.cwd,
                  listSessions: () => current.listSessions(),
                  openSession: async (id: string) => {
                    current = await current.reopen(id);
                    return current as unknown as Session;
                  },
                  renameSession: (id: string, name: string) => current.renameSession(id, name),
                  deleteSession: (id: string) => current.deleteSession(id),
                  setSessionPinned: (id: string, pinned: boolean) => current.setSessionPinned(id, pinned),
                  setSessionArchived: (id: string, archived: boolean) => current.setSessionArchived(id, archived),
                };
                host.dispatch({ type: "clear" });
                host.setController(nextController);
                host.setSession(remote as unknown as Session);
                host.dispatch({
                  type: "init",
                  sessionId: remote.id,
                  cwd: remote.getCwd(),
                  model: remote.getModel(),
                  permissionMode: host.state.permissionMode,
                  agentMode: remote.getAgentMode(),
                });
                openBrowser(webPageUrl(handle.host, handle.port, handle.token || undefined));
                host.dispatch({
                  type: "set-notice",
                  text: `Started a local web server (${handle.host}:${handle.port}) and opened the browser — it shares this session.`,
                });
                // The old in-process host.session object is superseded by the serve's
                // live instance (same id, resumed from JSONL); release it.
                void prev.dispose?.().catch(() => undefined);
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: `/web failed: ${err instanceof Error ? err.message : String(err)}`,
                });
              }
              return { kind: "done" };
            }
            case "schedule-list": {
              try {
                const { listScheduledTasks } = await import("@codepilot/core");
                const tasks = await listScheduledTasks();
                if (tasks.length === 0) {
                  host.dispatch({
                    type: "set-notice",
                    text: "No scheduled/idle tasks. Add via Settings → Schedule or connectors UI.",
                  });
                } else {
                  const lines = tasks.map(
                    (t) =>
                      `${t.enabled ? "●" : "○"} ${t.id} [${t.kind}] ${t.title}` +
                      (t.lastStatus ? ` last=${t.lastStatus}` : ""),
                  );
                  host.dispatch({ type: "set-notice", text: lines.join("\n") });
                }
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: err instanceof Error ? err.message : String(err),
                });
              }
              return { kind: "done" };
            }
            case "gc-artifacts": {
              try {
                const { gcProjectArtifacts } = await import("@codepilot/core");
                const res = await gcProjectArtifacts(host.cwd);
                const kb = (res.bytesReclaimed / 1024).toFixed(1);
                host.dispatch({
                  type: "set-notice",
                  text:
                    res.removed.length === 0
                      ? `Artifacts: nothing to reclaim (${res.scanned} on disk, ${res.referenced} referenced).`
                      : `Reclaimed ${res.removed.length} artifact${res.removed.length === 1 ? "" : "s"} (${kb} KB); ${res.referenced} still referenced.`,
                });
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: err instanceof Error ? err.message : String(err),
                });
              }
              return { kind: "done" };
            }
            case "find": {
              const runFind = (query: string): void => {
                const rows = host.state.rows;
                const matches = searchRows(rows, rowKeys(rows), query);
                if (matches.length === 0) {
                  host.dispatch({ type: "set-notice", text: `No matches for "${query}"` });
                  return;
                }
                // Repeat searches with the same query step to the next older
                // match, wrapping back to the newest at the bottom.
                const prev = host.findStateRef.current;
                let pos = matches.length - 1;
                if (prev && prev.query === query) {
                  const cur = matches.findIndex((m) => m.key === prev.key);
                  pos = cur > 0 ? cur - 1 : matches.length - 1;
                }
                const match = matches[pos]!;
                host.findStateRef.current = { query, key: match.key };
                host.jumpToEntry(match.key);
                const ordinal = matches.length - pos;
                host.dispatch({
                  type: "set-notice",
                  text: `[${ordinal}/${matches.length}] ${match.snippet}${matches.length > 1 ? " — /find again for the next older match" : ""}`,
                });
              };
              if (result.query) {
                runFind(result.query);
              } else {
                host.setTextOverlay({
                  title: "Find in transcript",
                  placeholder: "search text…",
                  onSubmit: (text) => {
                    host.setTextOverlay(null);
                    if (text.trim()) runFind(text.trim());
                  },
                });
              }
              return { kind: "done" };
            }
            case "rename": {
              const applyRename = (name: string): void => {
                const trimmed = name.trim();
                void (async () => {
                  try {
                    if (host.controller.kind === "remote") {
                      await host.controller.renameSession(host.session.id, trimmed);
                    } else if (host.controller.kind === "core") {
                      // Prefer the live session's setter when present: it updates
                      // the in-memory title (fork inheritance, getTitle readers)
                      // and persists the same sidecar renameSession writes.
                      const live = host.session as unknown as { setTitle?: (t: string) => Promise<void> };
                      if (live.setTitle) await live.setTitle(trimmed);
                      else await host.controller.core.renameSession(host.session.id, trimmed);
                    } else {
                      host.dispatch({ type: "set-notice", text: "Rename is not available in mock mode" });
                      return;
                    }
                    host.dispatch({
                      type: "set-notice",
                      text: trimmed
                        ? `Session renamed to "${trimmed}" — visible in /resume`
                        : "Session name cleared — the derived title shows again",
                    });
                  } catch (err: unknown) {
                    host.dispatch({
                      type: "set-notice",
                      text: `Rename failed: ${err instanceof Error ? err.message : String(err)}`,
                    });
                  }
                })();
              };
              if (result.name !== undefined) {
                applyRename(result.name);
              } else {
                host.setTextOverlay({
                  title: "Rename session",
                  placeholder: "new name — submit empty to clear…",
                  allowEmptySubmit: true,
                  onSubmit: (text) => {
                    host.setTextOverlay(null);
                    applyRename(text);
                  },
                });
              }
              return { kind: "done" };
            }
            case "copy": {
              const text = lastAssistantText(host.session.getEvents());
              if (!text) {
                host.dispatch({ type: "set-notice", text: "No assistant reply to copy yet" });
                return { kind: "done" };
              }
              const how = copyToClipboard(text);
              host.dispatch({
                type: "set-notice",
                text:
                  how === "failed"
                    ? "No clipboard helper found — select and copy by hand"
                    : `Copied ${text.length} chars to the clipboard${how === "osc52" ? " (via OSC 52)" : ""}`,
              });
              return { kind: "done" };
            }
            case "share": {
              host.dispatch({ type: "set-notice", text: "Sharing session as a secret gist…" });
              void shareSessionViaGist(host.session.id)
                .then((share) => {
                  if (share.ok) {
                    host.dispatch({
                      type: "set-notice",
                      text: `Shared — anyone with this link can read the transcript: ${share.gistUrl}`,
                    });
                  } else if (share.reason !== "aborted") {
                    host.dispatch({ type: "set-notice", text: `Share failed: ${share.detail}` });
                  }
                })
                .catch((err: unknown) => {
                  host.dispatch({
                    type: "set-notice",
                    text: `Share failed: ${err instanceof Error ? err.message : String(err)}`,
                  });
                });
              return { kind: "done" };
            }
            case "export": {
              try {
                const body = await exportSession(host.session.id, result.format);
                const ext =
                  result.format === "markdown"
                    ? "md"
                    : result.format === "jsonl"
                      ? "jsonl"
                      : result.format === "html"
                        ? "html"
                        : "invocations.jsonl";
                const dest = resolvePath(
                  host.cwd,
                  result.outPath ?? `codepilot-session-${host.session.id}.${ext}`,
                );
                await writeFile(dest, body, "utf-8");
                host.dispatch({ type: "set-notice", text: `Exported ${result.format} → ${dest}` });
              } catch (err: unknown) {
                host.dispatch({
                  type: "set-notice",
                  text: `Export failed: ${err instanceof Error ? err.message : String(err)}`,
                });
              }
              return { kind: "done" };
            }
    case "exit":
      host.setExitPending(true);
      return { kind: "done" };
    default: {
      const _exhaustive: never = result;
      void _exhaustive;
      return { kind: "done" };
    }
  }
}

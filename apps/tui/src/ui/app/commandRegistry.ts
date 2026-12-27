/**
 * Slash-command dispatch registry — the data-driven replacement
 * for the original 70-case switch. Each domain module registers its handlers;
 * the dispatcher in commandHandlers.ts is a parse + lookup + invoke pipeline.
 */

import type { CommandResult } from "../commands.js";
import type { SlashCommandHost, SlashCommandOutcome } from "./slashTypes.js";
import { handlePickTheme, handleSetTheme, handleSetVim } from "./handlersAppearance.js";
import { handleUndo, handleRedo, handleRewind, handleBranch, handleLabel, handleShowDiff } from "./handlersHistory.js";
import {
  handleShowMcp,
  handleShowHooks,
  handleShowAgents,
  handleShowSkills,
  handleShowInvocations,
  handleShowTasks,
  handleShowContext,
  handleShowCost,
  handleShowUsage,
  handleShowArtifacts,
  handleShowTree,
  handleShowPlugins,
  handleShowPlan,
} from "./handlersIntrospection.js";
import {
  handleNoop,
  handleSystem,
  handleHelp,
  handleUnknownCommand,
  handleSubmitPrompt,
  handleUserBash,
  handleBrowserDirect,
  handleCustomCommand,
} from "./handlersMeta.js";
import {
  handleListModels,
  handleSetModel,
  handlePickThink,
  handleSetThink,
  handleSetThinkDefault,
  handlePickProvider,
  handleSetProvider,
} from "./handlersModelProvider.js";
import { handlePickMode, handleSetMode, handlePickPreset, handleSetPreset, handlePickAgent, handleSetAgentMode } from "./handlersModes.js";
import {
  handleConnect,
  handleSetup,
  handlePickSession,
  handleListSessions,
  handleResume,
  handleClear,
  handleExit,
  handleReload,
  handleClone,
  handleFork,
  handleRename,
  handleLogin,
  handleLogout,
  handleTrust,
} from "./handlersSessionLifecycle.js";
import {
  handlePickGoal,
  handleGoal,
  handleRetry,
  handleCompact,
  handleExport,
  handleShare,
  handleCopy,
  handleFind,
  handleInit,
  handleRemoteQr,
  handleOpenWeb,
  handleScheduleList,
  handleGcArtifacts,
} from "./handlersWork.js";

/** Correlated-union dispatch: indexing by result.kind loses the narrowing, so
 * handlers take the widened type and the single cast lives at the call site. */
export type SlashHandler = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  result: any,
  host: SlashCommandHost,
) => Promise<SlashCommandOutcome>;

export const SLASH_HANDLERS: Partial<Record<CommandResult["kind"], SlashHandler>> = {
  "pick-theme": handlePickTheme,
  "set-theme": handleSetTheme,
  "set-vim": handleSetVim,
  undo: handleUndo,
  redo: handleRedo,
  rewind: handleRewind,
  branch: handleBranch,
  label: handleLabel,
  "show-diff": handleShowDiff,
  "show-mcp": handleShowMcp,
  "show-hooks": handleShowHooks,
  "show-agents": handleShowAgents,
  "show-skills": handleShowSkills,
  "show-invocations": handleShowInvocations,
  "show-tasks": handleShowTasks,
  "show-context": handleShowContext,
  "show-cost": handleShowCost,
  "show-usage": handleShowUsage,
  "show-artifacts": handleShowArtifacts,
  "show-tree": handleShowTree,
  "show-plugins": handleShowPlugins,
  "show-plan": handleShowPlan,
  noop: handleNoop,
  system: handleSystem,
  help: handleHelp,
  "unknown-command": handleUnknownCommand,
  "submit-prompt": handleSubmitPrompt,
  "user-bash": handleUserBash,
  "browser-direct": handleBrowserDirect,
  "custom-command": handleCustomCommand,
  "list-models": handleListModels,
  "set-model": handleSetModel,
  "pick-think": handlePickThink,
  "set-think": handleSetThink,
  "set-think-default": handleSetThinkDefault,
  "pick-provider": handlePickProvider,
  "set-provider": handleSetProvider,
  "pick-mode": handlePickMode,
  "set-mode": handleSetMode,
  "pick-preset": handlePickPreset,
  "set-preset": handleSetPreset,
  "pick-agent": handlePickAgent,
  "set-agent-mode": handleSetAgentMode,
  connect: handleConnect,
  setup: handleSetup,
  "pick-session": handlePickSession,
  "list-sessions": handleListSessions,
  resume: handleResume,
  clear: handleClear,
  exit: handleExit,
  reload: handleReload,
  clone: handleClone,
  fork: handleFork,
  rename: handleRename,
  login: handleLogin,
  logout: handleLogout,
  trust: handleTrust,
  "pick-goal": handlePickGoal,
  goal: handleGoal,
  retry: handleRetry,
  compact: handleCompact,
  export: handleExport,
  share: handleShare,
  copy: handleCopy,
  find: handleFind,
  init: handleInit,
  "remote-qr": handleRemoteQr,
  "open-web": handleOpenWeb,
  "schedule-list": handleScheduleList,
  "gc-artifacts": handleGcArtifacts,
};

export { handleDefault } from "./handlersMeta.js";

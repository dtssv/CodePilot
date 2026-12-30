/**
 * Session RPC handlers — barrel. Implementation lives
 * in session{Lifecycle,Control,Branching,Permissions,Subagents}.ts plus the shared
 * helper module; this file preserves the exact original export surface.
 */

export {
  liveSessionOrThrow,
  sliceHistoryBefore,
  sliceHistoryTail,
} from "./sessionHandlerShared.js";
export {
  handleSessionArchive,
  handleSessionDelete,
  handleSessionHistory,
  handleSessionInvocationLedger,
  handleSessionList,
  handleSessionMedia,
  handleSessionSearch,
  handleSessionNew,
  handleSessionPin,
  handleSessionReload,
  handleSessionRename,
  handleSessionResume,
} from "./sessionLifecycle.js";
export {
  handleSessionAbortUserBash,
  handleSessionCommandGrants,
  handleSessionDescribeAgents,
  handleSessionDescribeHooks,
  handleSessionDescribeSkills,
  handleSessionExport,
  handleSessionGetBudgetReport,
  handleSessionGetUsage,
  handleSessionGetCacheWaste,
  handleSessionGetEndpoint,
  handleSessionGetEnvironment,
  handleSessionGetPermissionProfile,
  handleSessionGetSandboxStatus,
  handleSessionGoal,
  handleSessionProjectTrust,
  handleSessionRedo,
  handleSessionSetLabel,
  handleSessionSetMode,
  handleSessionSetModel,
  handleSessionSetPermissionMode,
  handleSessionSetPreset,
  handleSessionSetProjectTrust,
  handleSessionSetReasoningEffort,
  handleSessionShare,
  handleSessionUndo,
  handleSessionBrowserDirect,
  handleSessionUserBash,
} from "./sessionControl.js";
export {
  handleSessionBranch,
  handleSessionBranchFrom,
  handleSessionBranchNodes,
  handleSessionBranchTree,
  handleSessionFork,
  handleSessionForkPoints,
} from "./sessionBranching.js";
export {
  handlePermissionRespond,
  handlePermissionsAdd,
  handlePermissionsList,
  handlePermissionsRemove,
  handleQuestionRespond,
} from "./sessionPermissions.js";
export {
  handleSessionSubagentInterrupt,
  handleSessionSubagentList,
  handleSessionSubagentWait,
} from "./sessionSubagents.js";
export {
  handleSessionPluginUiEvent,
  handleSessionPluginUiState,
} from "./sessionPluginUi.js";

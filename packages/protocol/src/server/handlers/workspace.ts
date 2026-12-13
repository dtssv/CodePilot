/**
 * Workspace RPC handlers — barrel. Implementation lives
 * in workspace{Files,Completion,Commands}.ts; exact original export surface.
 */

export {
  handleWorkspaceBrowse,
  handleWorkspaceList,
  handleWorkspacePickFolder,
  handleWorkspaceRead,
  handleWorkspaceResolve,
  handleWorkspaceSearch,
  handleWorkspaceStat,
  handleWorkspaceWatch,
  handleWorkspaceWrite,
  stopWatcher,
} from "./workspaceFiles.js";
export {
  handleWorkspaceComplete,
  splitCompletionPathQuery,
} from "./workspaceCompletion.js";
export {
  handleCommandsExpand,
  handleCommandsList,
} from "./workspaceCommands.js";

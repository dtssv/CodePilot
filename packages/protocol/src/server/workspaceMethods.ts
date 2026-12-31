/**
 * Workspace+git RPC method registrations. Split from server.ts registerServer.
 */

import { Peer } from "../rpc.js";
import { type ServerContext } from "./context.js";
import {
  handleGitBranches,
  handleGitCheckout,
  handleGitCommit,
  handleGitCommitMessage,
  handleGitFetch,
  handleGitInit,
  handleGitPull,
  handleGitPush,
  handleGitStage,
  handleGitUnstage,
  handleWorkspaceGitDiff,
  handleWorkspaceGitStatus,
} from "./handlers/git.js";
import { handleWorkspaceSetTrust, handleWorkspaceTrust } from "./handlers/projectTrust.js";
import { handleWorkspaceInit } from "./handlers/system.js";
import {
  handleWorkspaceBrowse,
  handleWorkspaceComplete,
  handleWorkspaceList,
  handleWorkspacePickFolder,
  handleWorkspaceRead,
  handleWorkspaceResolve,
  handleWorkspaceSearch,
  handleWorkspaceStat,
  handleWorkspaceWatch,
  handleWorkspaceWrite,
} from "./handlers/workspace.js";
import { registerMethod } from "./typedRegister.js";
import {
  type GitActionParams,
  type GitBranchesResult,
  type GitCheckoutParams,
  type GitCommitMessageResult,
  type GitCommitParams,
  type GitGenericResult,
  type GitPushPullParams,
  type WorkspaceBrowseParams,
  type WorkspaceBrowseResult,
  type WorkspaceCompleteParams,
  type WorkspaceCompleteResult,
  type WorkspaceGitDiffParams,
  type WorkspaceGitDiffResult,
  type WorkspaceGitStatusResult,
  type WorkspaceListParams,
  type WorkspaceListResult,
  type WorkspacePickFolderResult,
  type WorkspaceReadParams,
  type WorkspaceReadResult,
  type WorkspaceResolveParams,
  type WorkspaceResolveResult,
  type WorkspaceSearchParams,
  type WorkspaceSearchResult,
  type WorkspaceStatParams,
  type WorkspaceStatResult,
  type WorkspaceWatchParams,
  type WorkspaceWatchResult,
  type WorkspaceWriteParams,
  type WorkspaceWriteResult,
} from "./wireTypes.js";

export function registerWorkspaceMethods(peer: Peer, ctx: ServerContext): void {
  registerMethod<WorkspaceListParams, WorkspaceListResult>(peer, "workspace/list", (p) => handleWorkspaceList(ctx, p));

  registerMethod<Record<string, never>, WorkspacePickFolderResult>(peer, "workspace/pickFolder", () => handleWorkspacePickFolder());

  registerMethod<WorkspaceBrowseParams, WorkspaceBrowseResult>(peer, "workspace/browse", (p) => handleWorkspaceBrowse(ctx, p));

  registerMethod<WorkspaceReadParams, WorkspaceReadResult>(peer, "workspace/read", (p) => handleWorkspaceRead(ctx, p));

  registerMethod<WorkspaceResolveParams, WorkspaceResolveResult>(peer, "workspace/resolve", (p) => handleWorkspaceResolve(ctx, p));

  registerMethod<WorkspaceSearchParams, WorkspaceSearchResult>(peer, "workspace/search", (p) => handleWorkspaceSearch(ctx, p));

  registerMethod<WorkspaceCompleteParams, WorkspaceCompleteResult>(peer, "workspace/complete", (p) => handleWorkspaceComplete(ctx, p));

  registerMethod<WorkspaceWriteParams, WorkspaceWriteResult>(peer, "workspace/write", (p) => handleWorkspaceWrite(ctx, p));

  registerMethod<{ cwd?: string | undefined }, WorkspaceGitStatusResult>(peer, "workspace/git-status", (p) => handleWorkspaceGitStatus(ctx, p));

  registerMethod<WorkspaceGitDiffParams, WorkspaceGitDiffResult>(peer, "workspace/git-diff", (p) => handleWorkspaceGitDiff(ctx, p));

  registerMethod<{ cwd?: string | undefined }, GitBranchesResult>(peer, "git/branches", (p) => handleGitBranches(ctx, p));

  registerMethod<{ cwd?: string | undefined }, GitGenericResult>(peer, "git/init", (p) => handleGitInit(ctx, p));

  registerMethod<GitActionParams, GitGenericResult>(peer, "git/stage", (p) => handleGitStage(ctx, p));

  registerMethod<GitActionParams, GitGenericResult>(peer, "git/unstage", (p) => handleGitUnstage(ctx, p));

  registerMethod<GitCommitParams, GitGenericResult>(peer, "git/commit", (p) => handleGitCommit(ctx, p));

  registerMethod<GitPushPullParams, GitGenericResult>(peer, "git/push", (p) => handleGitPush(ctx, p));

  registerMethod<GitPushPullParams, GitGenericResult>(peer, "git/pull", (p) => handleGitPull(ctx, p));

  registerMethod<GitPushPullParams, GitGenericResult>(peer, "git/fetch", (p) => handleGitFetch(ctx, p));

  registerMethod<GitCheckoutParams, GitGenericResult>(peer, "git/checkout", (p) => handleGitCheckout(ctx, p));

  registerMethod<{ cwd?: string | undefined; sessionId?: string | undefined }, GitCommitMessageResult>(peer, "git/commit-message", (p) =>
    handleGitCommitMessage(ctx, p),
  );

  registerMethod<{ cwd: string }, { trusted: boolean; undecided: boolean; resourcesPresent: boolean; broad: boolean }>(peer, "workspace/trust", (p) =>
    handleWorkspaceTrust(ctx, p),
  );

  registerMethod<{ cwd: string; trusted: boolean }, { trusted: boolean; undecided: boolean; resourcesPresent: boolean; broad: boolean }>(
    peer,
    "workspace/set-trust",
    (p) => handleWorkspaceSetTrust(ctx, p),
  );

  registerMethod<WorkspaceStatParams, WorkspaceStatResult>(peer, "workspace/stat", (p) => handleWorkspaceStat(ctx, p));

  registerMethod<WorkspaceWatchParams, WorkspaceWatchResult>(peer, "workspace/watch", (p) => handleWorkspaceWatch(ctx, p));

  registerMethod<
    {
      force?: boolean | undefined;
      filename?: "AGENTS.md" | "CODEPILOT.md" | undefined;
    },
    { path: string; created: boolean; skipped: boolean }
  >(peer, "workspace/init", (p) => handleWorkspaceInit(ctx, p));
}

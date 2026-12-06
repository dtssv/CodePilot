// Host-side git machinery protection. Snapshot commits, worktree management
// and merge integration are implementation details of the agent runtime —
// the user's repo hooks were never written for them (a pre-commit linter can
// corrupt or fail an internal commit), and a repo carrying core.hooksPath
// would otherwise execute repo-controlled code at host privilege without any
// user invocation: the same `git commit` the agent runs in its sandboxed
// shell confines the hook, the machinery's host-side twin must not be bare.
// `/dev/null` is not a directory, so every hook lookup in it comes up empty.

/** Args prefix disabling repo hooks for one invocation. */
export const GIT_NO_HOOKS_PREFIX = ["-c", "core.hooksPath=/dev/null"];

/** `git` argument list with repo hooks disabled, for host-side machinery. */
export function machineryGitArgs(args: string[]): string[] {
  return [...GIT_NO_HOOKS_PREFIX, ...args];
}

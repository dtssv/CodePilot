/**
 * Workspace-domain wire schemas (browse/read/write/watch, git, completion).
 * Split from wireSchemas.ts.
 */

import { z } from "zod";
import {
  CommandKindSchema,
  CommandSourceSchema,
  CompletionKindSchema,
  SessionId,
  WorkspaceEncodingSchema,
  WorkspaceEntryKindSchema,
} from "./wireSchemaPrims.js";

export const WorkspaceListParamsSchema = z.object({
  path: z.string().optional(),
  cwd: z.string().optional(),
});

export type WorkspaceListParams = z.infer<typeof WorkspaceListParamsSchema>;

export const WorkspaceEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  kind: WorkspaceEntryKindSchema,
  size: z.number().optional(),
});

export type WorkspaceEntry = z.infer<typeof WorkspaceEntrySchema>;

export const WorkspaceListResultSchema = z.object({
  path: z.string(),
  entries: z.array(WorkspaceEntrySchema),
});

export type WorkspaceListResult = z.infer<typeof WorkspaceListResultSchema>;

export const WorkspacePickFolderResultSchema = z.object({
  path: z.string().nullable(),
  supported: z.boolean(),
});

export type WorkspacePickFolderResult = z.infer<typeof WorkspacePickFolderResultSchema>;

export const WorkspaceBrowseParamsSchema = z.object({
  path: z.string().optional(),
  cwd: z.string().optional(),
});

export type WorkspaceBrowseParams = z.infer<typeof WorkspaceBrowseParamsSchema>;

const WorkspaceBrowseEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  kind: WorkspaceEntryKindSchema,
});

export const WorkspaceBrowseResultSchema = z.object({
  path: z.string(),
  parent: z.string().optional(),
  entries: z.array(WorkspaceBrowseEntrySchema),
  roots: z.array(z.object({ label: z.string(), path: z.string() })),
});

export type WorkspaceBrowseResult = z.infer<typeof WorkspaceBrowseResultSchema>;

export const WorkspaceReadParamsSchema = z.object({
  path: z.string(),
  cwd: z.string().optional(),
});

export type WorkspaceReadParams = z.infer<typeof WorkspaceReadParamsSchema>;

export const WorkspaceReadResultSchema = z.object({
  path: z.string(),
  content: z.string(),
  size: z.number(),
  hash: z.string(),
  truncated: z.boolean(),
  encoding: WorkspaceEncodingSchema.optional(),
  mediaType: z.string().optional(),
  /** Set to "directory" when the requested path is a folder: `content` is
   * empty and `entries` carries one level of its listing, so the preview can
   * show contents instead of failing with EISDIR. Omitted for files. */
  kind: WorkspaceEntryKindSchema.optional(),
  entries: z.array(WorkspaceEntrySchema).optional(),
});

export type WorkspaceReadResult = z.infer<typeof WorkspaceReadResultSchema>;

export const WorkspaceSearchParamsSchema = z.object({
  query: z.string(),
  path: z.string().optional(),
  maxResults: z.number().int().optional(),
  cwd: z.string().optional(),
});

export type WorkspaceSearchParams = z.infer<typeof WorkspaceSearchParamsSchema>;

export const WorkspaceSearchResultSchema = z.object({
  matches: z.array(z.object({ path: z.string(), line: z.number().int(), text: z.string() })),
  truncated: z.boolean(),
});

export type WorkspaceSearchResult = z.infer<typeof WorkspaceSearchResultSchema>;

export const CommandsListParamsSchema = z.object({
  cwd: z.string().optional(),
});

export type CommandsListParams = z.infer<typeof CommandsListParamsSchema>;

export const CommandInfoRpcSchema = z.object({
  name: z.string(),
  description: z.string(),
  argumentHint: z.string().optional(),
  source: CommandSourceSchema,
  kind: CommandKindSchema,
});

export type CommandInfoRpc = z.infer<typeof CommandInfoRpcSchema>;

export const CommandsListResultSchema = z.object({
  commands: z.array(CommandInfoRpcSchema),
  warnings: z.array(z.string()),
});

export type CommandsListResult = z.infer<typeof CommandsListResultSchema>;

export const CommandsExpandParamsSchema = z.object({
  name: z.string(),
  args: z.string().optional(),
  cwd: z.string().optional(),
});

export type CommandsExpandParams = z.infer<typeof CommandsExpandParamsSchema>;

export const CommandsExpandResultSchema = z.object({
  prompt: z.string(),
  model: z.string().optional(),
  allowedTools: z.array(z.string()).optional(),
  source: CommandSourceSchema,
});

export type CommandsExpandResult = z.infer<typeof CommandsExpandResultSchema>;

export type CompletionKind = z.infer<typeof CompletionKindSchema>;

export const WorkspaceCompleteParamsSchema = z.object({
  query: z.string(),
  kinds: z.array(CompletionKindSchema).optional(),
  maxResults: z.number().int().optional(),
  cwd: z.string().optional(),
});

export type WorkspaceCompleteParams = z.infer<typeof WorkspaceCompleteParamsSchema>;

export const CompletionCandidateSchema = z.object({
  kind: CompletionKindSchema,
  value: z.string(),
  label: z.string(),
  detail: z.string().optional(),
});

export type CompletionCandidate = z.infer<typeof CompletionCandidateSchema>;

export const WorkspaceCompleteResultSchema = z.object({
  candidates: z.array(CompletionCandidateSchema),
  truncated: z.boolean().optional(),
});

export type WorkspaceCompleteResult = z.infer<typeof WorkspaceCompleteResultSchema>;

export const WorkspaceResolveParamsSchema = z.object({
  path: z.string(),
  cwd: z.string().optional(),
});

export type WorkspaceResolveParams = z.infer<typeof WorkspaceResolveParamsSchema>;

export const WorkspaceResolveResultSchema = z.object({
  path: z.string(),
  absolute: z.string(),
  exists: z.boolean(),
});

export type WorkspaceResolveResult = z.infer<typeof WorkspaceResolveResultSchema>;

export const WorkspaceWriteParamsSchema = z.object({
  path: z.string(),
  content: z.string(),
  expectedSize: z.number().optional(),
  expectedHash: z.string().optional(),
  cwd: z.string().optional(),
});

export type WorkspaceWriteParams = z.infer<typeof WorkspaceWriteParamsSchema>;

export const WorkspaceWriteResultSchema = z.object({
  path: z.string(),
  size: z.number(),
  hash: z.string(),
});

export type WorkspaceWriteResult = z.infer<typeof WorkspaceWriteResultSchema>;

export const WorkspaceGitStatusResultSchema = z.object({
  branch: z.string(),
  files: z.array(
    z.object({
      path: z.string(),
      index: z.string(),
      worktree: z.string(),
      status: z.string(),
    }),
  ),
});

export type WorkspaceGitStatusResult = z.infer<typeof WorkspaceGitStatusResultSchema>;

export const WorkspaceGitDiffParamsSchema = z.object({
  path: z.string().optional(),
  staged: z.boolean().optional(),
  cwd: z.string().optional(),
});

export type WorkspaceGitDiffParams = z.infer<typeof WorkspaceGitDiffParamsSchema>;

export const WorkspaceGitDiffResultSchema = z.object({
  path: z.string().optional(),
  diff: z.string(),
  truncated: z.boolean(),
});

export type WorkspaceGitDiffResult = z.infer<typeof WorkspaceGitDiffResultSchema>;

export const GitBranchesResultSchema = z.object({
  current: z.string(),
  branches: z.array(
    z.object({
      name: z.string(),
      current: z.boolean(),
      upstream: z.string().optional(),
      ahead: z.number().int().optional(),
      behind: z.number().int().optional(),
    }),
  ),
  tags: z.array(z.string()),
  detached: z.boolean(),
});

export type GitBranchesResult = z.infer<typeof GitBranchesResultSchema>;

export const GitActionParamsSchema = z.object({
  cwd: z.string().optional(),
  paths: z.array(z.string()).optional(),
});

export type GitActionParams = z.infer<typeof GitActionParamsSchema>;

export const GitCommitParamsSchema = z.object({
  cwd: z.string().optional(),
  message: z.string(),
  all: z.boolean().optional(),
});

export type GitCommitParams = z.infer<typeof GitCommitParamsSchema>;

export const GitPushPullParamsSchema = z.object({
  cwd: z.string().optional(),
  remote: z.string().optional(),
  branch: z.string().optional(),
  setUpstream: z.boolean().optional(),
});

export type GitPushPullParams = z.infer<typeof GitPushPullParamsSchema>;

export const GitCheckoutParamsSchema = z.object({
  cwd: z.string().optional(),
  branch: z.string(),
  create: z.boolean().optional(),
});

export type GitCheckoutParams = z.infer<typeof GitCheckoutParamsSchema>;

export const GitGenericResultSchema = z.object({
  ok: z.boolean(),
  output: z.string(),
});

export type GitGenericResult = z.infer<typeof GitGenericResultSchema>;

export const GitCommitMessageResultSchema = z.object({
  message: z.string(),
});

export type GitCommitMessageResult = z.infer<typeof GitCommitMessageResultSchema>;

export const InlineCompletionParamsSchema = z.object({
  prefix: z.string(),
  suffix: z.string(),
  path: z.string(),
  requestId: z.string(),
  cwd: z.string().optional(),
  sessionId: SessionId.optional(),
  maxTokens: z.number().int().optional(),
});

export type InlineCompletionParams = z.infer<typeof InlineCompletionParamsSchema>;

export const InlineCompletionResultSchema = z.object({
  completion: z.string(),
  requestId: z.string(),
  disabledReason: z.string().optional(),
});

export type InlineCompletionResult = z.infer<typeof InlineCompletionResultSchema>;

export const CompletionCancelParamsSchema = z.object({
  requestId: z.string(),
});

export type CompletionCancelParams = z.infer<typeof CompletionCancelParamsSchema>;

export const WorkspaceStatParamsSchema = z.object({
  path: z.string(),
  cwd: z.string().optional(),
});

export type WorkspaceStatParams = z.infer<typeof WorkspaceStatParamsSchema>;

export const WorkspaceStatResultSchema = z.object({
  path: z.string(),
  exists: z.boolean(),
  size: z.number(),
  hash: z.string(),
  modifiedAt: z.number().optional(),
});

export type WorkspaceStatResult = z.infer<typeof WorkspaceStatResultSchema>;

export const WorkspaceWatchParamsSchema = z.object({
  path: z.string().optional(),
  cwd: z.string().optional(),
});

export type WorkspaceWatchParams = z.infer<typeof WorkspaceWatchParamsSchema>;

export const WorkspaceWatchResultSchema = z.object({
  watching: z.boolean(),
  path: z.string(),
});

export type WorkspaceWatchResult = z.infer<typeof WorkspaceWatchResultSchema>;

const WatchChangeKindSchema = z.enum(["rename", "change"]);

export const WorkspaceChangedParamsSchema = z.object({
  path: z.string(),
  kinds: z.array(WatchChangeKindSchema),
  error: z.string().optional(),
});

export type WorkspaceChangedParams = z.infer<typeof WorkspaceChangedParamsSchema>;

export const SandboxStatusWireSchema = z
  .object({
    mode: z.enum(["off", "workspace-write", "read-only"]),
    unavailable: z.boolean(),
    backend: z.enum(["seatbelt", "bwrap", "landlock", "wsl-bwrap", "win32-acl", "win32-jobobject", "none"]),
    enforcement: z.enum(["full", "partial", "unavailable"]),
    missing: z.array(z.string()),
    /** Seatbelt read confinement posture where the platform exposes one. */
    readModel: z.enum(["strict", "open", "legacy"]).optional(),
    /** Configured read/write openings (sandbox.readablePaths/writablePaths). */
    openings: z
      .object({
        readable: z.array(z.string()),
        writable: z.array(z.string()),
      })
      .optional(),
    network: z
      .object({
        mode: z.enum(["off", "full", "proxy"]),
        enforcement: z.enum(["enforced", "best-effort", "unavailable"]).optional(),
        defaulted: z.boolean().optional(),
        allowCount: z.number().int().nonnegative(),
        reason: z.string().optional(),
      })
      .optional(),
    reason: z
      .object({
        backend: z.enum(["seatbelt", "bwrap", "landlock", "wsl-bwrap", "win32-acl", "win32-jobobject", "none"]),
        platform: z.string(),
        hint: z.string(),
      })
      .optional(),
  })
  .passthrough();

export type SandboxStatusWire = z.infer<typeof SandboxStatusWireSchema>;

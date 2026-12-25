// Shared rendering-agnostic primitives for CodePilot clients.

export * from "./fence.js";
export * from "./permissionExplanation.js";
export { environmentHeaderSegments, environmentHeaderLine } from "./environmentHeader.js";
export { forkNoticeCopy, cloneNoticeCopy, resumeNoticeCopy, noticeKindLabel, compactionTitle, compactionAnnotation } from "./sessionStateCopy.js";
export { errorRecoveryCopy } from "./errorRecoveryCopy.js";
export { formatCopy, attemptRowCopy, retryRowCopy } from "./turnEventCopy.js";
export type { CopyTemplate } from "./turnEventCopy.js";
export type { EnvironmentHeaderInput } from "./environmentHeader.js";
export * from "./commandArgs.js";
export * from "./browserTaskPrompt.js";
export * from "./markdownBlocks.js";
export * from "./messageContent.js";
export { hasVisibleAssistantContent, splitThinking, stripGoalStatus, stripThinking } from "@codepilot/contracts/thinking.js";
export type { ThinkingSegment } from "@codepilot/contracts/thinking.js";
export * from "./transcriptProjection.js";
export * from "./transcriptStateProjection.js";
export * from "./subagentProjection.js";
export * from "./transcriptRowShape.js";
export * from "./transcriptRowMaterialization.js";
export * from "./transcriptAdapterFactory.js";

export * from "./toolInputStream.js";
export * from "./eventCoalescer.js";

export * from "./fileChange.js";
export * from "./touchedFiles.js";

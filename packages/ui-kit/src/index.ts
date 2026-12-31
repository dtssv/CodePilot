// Shared rendering-agnostic primitives for CodePilot clients.

export type { ThinkingSegment } from "@codepilot/contracts/thinking.js";
export {
  hasVisibleAssistantContent,
  splitThinking,
  stripGoalStatus,
  stripThinking,
} from "@codepilot/contracts/thinking.js";
export * from "./browserTaskPrompt.js";
export * from "./commandArgs.js";
export * from "./completionCopy.js";
export type {
  DiffModel,
  DiffModelLine,
  DiffSpan,
  DiffSpanKind,
} from "./diffModel.js";
export {
  buildDiffModel,
  inlineSpans,
  parseGitDiffHeader,
  parseGitDiffModels,
  parseUnifiedPreview,
} from "./diffModel.js";
export * from "./diffView.js";
export type { EnvironmentHeaderInput } from "./environmentHeader.js";
export {
  environmentHeaderLine,
  environmentHeaderSegments,
} from "./environmentHeader.js";
export { errorRecoveryCopy } from "./errorRecoveryCopy.js";
export * from "./eventCoalescer.js";
export * from "./fence.js";
export * from "./fileChange.js";
export {
  detectUiLocale,
  type Locale,
  setUiLocale,
  t,
  uiLocale,
  ZH as UI_ZH,
} from "./locale.js";
export * from "./managementFormat.js";
export * from "./markdownBlocks.js";
export * from "./messageContent.js";
export {
  networkBlockedReason,
  networkProxyMissingReason,
  PACKAGE_REGISTRY_APPROVAL,
} from "./networkCopy.js";
export {
  permissionDeferredWhileTypingCopy,
  permissionPluginSourceCopy,
  permissionProfileCopy,
  sandboxEscalationAlwaysAllowCopy,
  sandboxEscalationRememberTitleCopy,
} from "./permissionCopy.js";
export * from "./permissionExplanation.js";
export { localizePermissionReason } from "./permissionReason.js";
export {
  IGNORED_PROJECT_SETTING_REASONS,
  ignoredProjectSettingsCopy,
  PROJECT_TRUST_COPY,
  type ProjectTrustCopy,
  projectTrustCopy,
  projectTrustFailedCopy,
} from "./projectTrustCopy.js";
export { questionSourceCopy } from "./questionCopy.js";
export {
  cloneNoticeCopy,
  compactionAnnotation,
  compactionTitle,
  forkNoticeCopy,
  noticeKindLabel,
  resumeNoticeCopy,
  sessionPersistHaltCopy,
} from "./sessionStateCopy.js";
export * from "./subagentProjection.js";
export * from "./toolInputStream.js";
export * from "./touchedFiles.js";
export * from "./transcriptAdapterFactory.js";
export * from "./transcriptProjection.js";
export * from "./transcriptRowMaterialization.js";
export * from "./transcriptRowShape.js";
export * from "./transcriptStateProjection.js";
export type { CopyTemplate } from "./turnEventCopy.js";
export { attemptRowCopy, formatCopy, retryRowCopy } from "./turnEventCopy.js";

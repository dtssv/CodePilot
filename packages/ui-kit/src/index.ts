// Shared rendering-agnostic primitives for CodePilot clients.

export * from "./fence.js";
export * from "./commandArgs.js";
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

import type { ContentBlock, ReasoningBlock, TextBlock, ToolResultBlock, ToolUseBlock } from "@codepilot/contracts/blocks.js";

export function textBlocks(content: readonly ContentBlock[]): TextBlock[] {
  return content.filter((b): b is TextBlock => b.type === "text");
}

export function reasoningBlocks(content: readonly ContentBlock[]): ReasoningBlock[] {
  return content.filter((b): b is ReasoningBlock => b.type === "reasoning");
}

export function toolUseBlocks(content: readonly ContentBlock[]): ToolUseBlock[] {
  return content.filter((b): b is ToolUseBlock => b.type === "tool_use");
}

export function toolResultBlocks(content: readonly ContentBlock[]): ToolResultBlock[] {
  return content.filter((b): b is ToolResultBlock => b.type === "tool_result");
}

export function contentText(content: readonly ContentBlock[]): string {
  return textBlocks(content)
    .map((b) => b.text)
    .join("");
}

export function contentReasoning(content: readonly ContentBlock[]): string {
  return reasoningBlocks(content)
    .map((b) => b.text)
    .join("");
}

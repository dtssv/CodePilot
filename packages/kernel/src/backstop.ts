// Output backstop: spill oversized tool results through the artifact store
// before they hit the wire. Leaf module — thin composition of spillHeadTail.

import type { ToolContext } from "./types.js";
import { spillHeadTail } from "./spill.js";

export const TOOL_RESULT_BACKSTOP_CHARS = 32_000;

export async function backstopToolOutput(
  ctx: ToolContext,
  content: string,
  artifactRef: string | undefined,
  label: string,
): Promise<{ content: string; artifactRef: string | undefined }> {
  if (content.length <= TOOL_RESULT_BACKSTOP_CHARS) return { content, artifactRef };
  const spilled = await spillHeadTail(ctx, content, label, {
    threshold: TOOL_RESULT_BACKSTOP_CHARS,
    head: 6_000,
    tail: 6_000,
  });
  return {
    content: spilled.content,
    artifactRef: spilled.artifactRef ?? artifactRef,
  };
}

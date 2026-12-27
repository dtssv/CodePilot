// Assistant message sealing: compose the persisted assistant event from the
// streamed pieces and bound oversized tool_use inputs at seal time. Extracted
// verbatim from runAgent. The seal is the freeze point — execution keeps the
// full tool input, but the persisted/send view is truncated INLINE here (not
// rewritten later) so the wire prefix is frozen once sealed.

import { measureToolInputChars, TOOL_INPUT_SPILL_CHARS, truncateToolCallInput } from "@codepilot/context/compaction.js";
import type { ContentBlock, ToolUseBlock } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";

interface ToolInputSpill {
  toolCallId: string;
  name: string;
  artifactRef: string;
  bytes: number;
}

interface AssistantSealInput {
  messageId: string;
  model: string | undefined;
  provider?: string | undefined;
  endpoint?: string | undefined;
  sealedReasoning: Array<{
    text: string;
    signature?: string | undefined;
    id?: string | undefined;
  }>;
  assistantReasoning: string[];
  assistantText: string[];
  toolCalls: ToolUseBlock[];
  /** Artifact sink for spilled oversized inputs (best-effort). */
  writeArtifact: (body: string, hint: string) => Promise<string>;
}

interface AssistantSeal {
  message: Event;
  spills: ToolInputSpill[];
}

/** Compose the assistant message event. Oversized tool inputs are truncated
 * for the sealed view with the full body spilled to an artifact when possible;
 * a hard floor guarantees even unexpected shapes shrink before persist. */
export async function buildAssistantSeal(input: AssistantSealInput): Promise<AssistantSeal> {
  const assistantContent: ContentBlock[] = [];
  for (const r of input.sealedReasoning) {
    assistantContent.push({
      type: "reasoning",
      text: r.text,
      ...(r.signature ? { signature: r.signature } : {}),
      ...(r.id ? { id: r.id } : {}),
    });
  }
  if (input.assistantReasoning.length > 0) {
    assistantContent.push({
      type: "reasoning",
      text: input.assistantReasoning.join(""),
    });
  }
  if (input.assistantText.length > 0) {
    assistantContent.push({ type: "text", text: input.assistantText.join("") });
  }
  const inputSpills: ToolInputSpill[] = [];
  for (const tc of input.toolCalls) {
    const originalChars = measureToolInputChars(tc.input);
    let viewInput: unknown = tc.input;
    if (originalChars > TOOL_INPUT_SPILL_CHARS) {
      let artifactRef: string | undefined;
      try {
        const body = typeof tc.input === "string" ? tc.input : JSON.stringify(tc.input ?? null);
        artifactRef = await input.writeArtifact(body, `tool_call_input:${tc.name}`);
      } catch {
        /* artifact write is best-effort; still truncate the sealed view */
      }
      viewInput = truncateToolCallInput(tc.input, {
        ...(artifactRef ? { artifactRef } : {}),
      });
      // Hard floor: unexpected shapes must still shrink before persist.
      if (measureToolInputChars(viewInput) > TOOL_INPUT_SPILL_CHARS) {
        const preview = (() => {
          try {
            return JSON.stringify(tc.input ?? null).slice(0, 700);
          } catch {
            return String(tc.input).slice(0, 700);
          }
        })();
        viewInput = {
          _truncated: true,
          tool: tc.name,
          originalChars,
          preview,
          ...(artifactRef ? { artifactRef } : {}),
        };
      }
      if (artifactRef) {
        inputSpills.push({
          toolCallId: tc.id,
          name: tc.name,
          artifactRef,
          bytes: originalChars,
        });
      }
    }
    assistantContent.push({
      type: "tool_use",
      id: tc.id,
      name: tc.name,
      input: viewInput,
    });
  }
  const message: Event = {
    type: "message",
    id: input.messageId,
    role: "assistant",
    content: assistantContent,
    model: input.model,
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.endpoint ? { endpoint: input.endpoint } : {}),
  };
  return { message, spills: inputSpills };
}

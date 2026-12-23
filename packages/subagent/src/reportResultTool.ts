// report_result tool: the guarded channel for sub-agent structured output.
// When a run requests outputSchema, this one-shot tool is injected into the
// sub-agent's registry; schema violations come back as tool errors the model
// must correct in-loop, so malformed output never reaches the parent silently.

import { z } from "zod";
import type { ToolDef } from "@codepilot/toolkernel/types.js";
import { validateAgainstJsonSchema } from "./outcome.js";

const REPORT_RESULT_TOOL = "report_result";

interface ReportResultCapture {
  /** The validated payload of the first successful call, once captured. */
  readonly payload: unknown;
  readonly captured: boolean;
}

/**
 * Build the one-shot report_result tool for one sub-agent run. The tool input
 * is always `{ result: <payload> }` — a uniform envelope so non-object output
 * schemas (arrays, scalars) work unchanged and the advertised wire schema
 * embeds the contract verbatim under the `result` property.
 *
 * Guard semantics: an invalid payload is a TOOL ERROR, not a captured result —
 * the violation list travels back to the model as corrective feedback and the
 * run continues until the payload conforms (or the step budget intervenes).
 * The second successful-valid call is rejected: the first capture wins, which
 * keeps "the result" single-valued by construction.
 */
export function createReportResultTool(
  outputSchema: Record<string, unknown>,
  capture: ReportResultCapture,
): ToolDef {
  return {
    name: REPORT_RESULT_TOOL,
    description:
      "Submit your final structured result. Call exactly once, when the task is complete. " +
      "The `result` payload must conform to the output schema given in your instructions; " +
      "a non-conforming payload is rejected with the list of violations to fix.",
    inputSchema: z.object({ result: z.unknown() }),
    permission: "read",
    permissionDomain: { kind: "content" },
    exposure: "direct",
    execute: async (input) => {
      const payload = (input as { result: unknown }).result;
      if (capture.captured) {
        return {
          content: "Error: a structured result was already submitted for this run. " +
            "The first submission stands — end your turn now.",
          isError: true,
        };
      }
      const verdict = validateAgainstJsonSchema(payload, outputSchema);
      if (!verdict.ok) {
        const listed = verdict.errors.slice(0, 12).map((e) => `- ${e}`).join("\n");
        const more = verdict.errors.length > 12
          ? `\n- …and ${verdict.errors.length - 12} more`
          : "";
        return {
          content:
            `Error: the result payload does not conform to the output schema. ` +
            `Fix every violation and call report_result again:\n${listed}${more}`,
          isError: true,
        };
      }
      (capture as { payload: unknown }).payload = payload;
      (capture as { captured: boolean }).captured = true;
      return {
        content: "Structured result accepted. Your task is complete — end your turn now.",
      };
    },
  };
}

/** Fresh per-run capture cell. */
export function createReportResultCapture(): ReportResultCapture {
  return { payload: undefined, captured: false };
}

// Evaluation helpers for the declarative permission-target domain tools carry
// on their definitions. The declaration can narrow where adjudication looks;
// it never grants authority by itself.

import type { ToolDef } from "./types.js";

type PermissionDomainCarrier = Pick<ToolDef, "permissionDomain">;

/** Root input member eligible for stream-time permission pre-adjudication,
 * or undefined when this tool's complete input must close first. */
export function streamingPermissionPrecheckField(tool: PermissionDomainCarrier): string | undefined {
  const domain = tool.permissionDomain;
  return domain?.kind === "path" && domain.streamingPrecheck === true ? domain.inputField : undefined;
}

/** The exact target string a sealed input carries in this tool's precheck
 * field. Strict byte equality is required before a stream-time decision may be
 * adopted: duplicate JSON keys can make the streaming member and the final
 * parsed object disagree. */
export function sealedPermissionPrecheckTarget(
  tool: PermissionDomainCarrier,
  input: unknown,
): string | undefined {
  const field = streamingPermissionPrecheckField(tool);
  if (!field || !input || typeof input !== "object") return undefined;
  const value = (input as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
}

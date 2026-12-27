import { createHash } from "node:crypto";
import type { Event, PermissionDecisionAuditScope, PermissionDecisionAuditSource } from "@codepilot/contracts/events.js";
import type { PolicyProvenance, PreflightPolicyMatrixStep } from "@codepilot/contracts/permissions.js";

function stableStringify(value: unknown): string {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`)
    .join(",")}}`;
}

/** Stable correlation fingerprint for a permission decision. The session log
 * already carries the tool_call input; this hash lets audit consumers match
 * retries/normalized forms without copying the input into a second row. */
export function permissionInputHash(input: unknown): string {
  return `sha256:${createHash("sha256").update(stableStringify(input)).digest("hex").slice(0, 16)}`;
}

export function buildPermissionDecisionEvent(input: {
  invocationId: string;
  requestId?: string | undefined;
  toolCallId?: string | undefined;
  parentToolCallId?: string | undefined;
  tool: string;
  decision: "allow" | "deny";
  source: PermissionDecisionAuditSource;
  scope: PermissionDecisionAuditScope;
  reason?: string | undefined;
  cause?: PolicyProvenance | undefined;
  matrixStep?: PreflightPolicyMatrixStep | undefined;
  policyVersion: number;
  toolInput: unknown;
  grantedRules?: string[] | undefined;
  classifier?: Extract<Event, { type: "permission_decision" }>["classifier"] | undefined;
}): Extract<Event, { type: "permission_decision" }> {
  return {
    type: "permission_decision",
    invocationId: input.invocationId,
    ...(input.requestId ? { requestId: input.requestId } : {}),
    ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
    ...(input.parentToolCallId ? { parentToolCallId: input.parentToolCallId } : {}),
    tool: input.tool,
    decision: input.decision,
    source: input.source,
    scope: input.scope,
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.cause ? { cause: input.cause } : {}),
    ...(input.matrixStep ? { matrixStep: input.matrixStep } : {}),
    policyVersion: input.policyVersion,
    inputHash: permissionInputHash(input.toolInput),
    ...(input.grantedRules?.length ? { grantedRules: [...input.grantedRules] } : {}),
    ...(input.classifier ? { classifier: input.classifier } : {}),
  };
}

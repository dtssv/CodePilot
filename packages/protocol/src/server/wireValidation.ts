/**
 * Runtime protocol validation built from the Zod registries.
 *
 * Shared by both directions: server dispatch/response and client receive.
 * Invalid request/response payloads fail explicitly with an RpcError;
 * invalid notifications are rejected fail-soft (logged and dropped) because
 * JSON-RPC notifications have no reply channel.
 */

import { ZodError, type ZodTypeAny } from "zod";
import { ErrorCode, RpcError, type Peer, type RpcWireValidator } from "../rpc.js";
import { canonicalMethod } from "./legacyAliases.js";
import { METHOD_PARAM_SCHEMAS } from "./wireSchemas.js";
import {
  CLIENT_NOTIFICATION_PARAM_SCHEMAS,
  METHOD_RESULT_SCHEMAS,
  REVERSE_REQUEST_PARAM_SCHEMAS,
  REVERSE_REQUEST_RESULT_SCHEMAS,
  SERVER_NOTIFICATION_PARAM_SCHEMAS,
} from "./wireSchemaResults.js";

function describeIssues(err: unknown): string {
  if (err instanceof ZodError) {
    return err.issues
      .slice(0, 4)
      .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "(root)"}: ${issue.message}`)
      .join("; ");
  }
  return err instanceof Error ? err.message : String(err);
}

function assertValid(schema: ZodTypeAny, value: unknown, label: string, code: number): void {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new RpcError(code, `${label}: ${describeIssues(parsed.error)}`);
  }
}

export function validateRequestParams(method: string, params: unknown): void {
  const canonical = canonicalMethod(method);
  const schema = (METHOD_PARAM_SCHEMAS as Record<string, ZodTypeAny>)[canonical] ?? (REVERSE_REQUEST_PARAM_SCHEMAS as Record<string, ZodTypeAny>)[method];
  if (!schema) return;
  assertValid(schema, params, `invalid params for ${method}`, ErrorCode.InvalidParams);
}

export function validateNotificationParams(method: string, params: unknown): void {
  const schema =
    (SERVER_NOTIFICATION_PARAM_SCHEMAS as Record<string, ZodTypeAny>)[method] ?? (CLIENT_NOTIFICATION_PARAM_SCHEMAS as Record<string, ZodTypeAny>)[method];
  if (!schema) return;
  assertValid(schema, params, `invalid notification params for ${method}`, ErrorCode.InvalidParams);
}

export function validateMethodResult(method: string, result: unknown): void {
  const canonical = canonicalMethod(method);
  const schema = (METHOD_RESULT_SCHEMAS as Record<string, ZodTypeAny>)[canonical] ?? (REVERSE_REQUEST_RESULT_SCHEMAS as Record<string, ZodTypeAny>)[method];
  if (!schema) return;
  assertValid(schema, result, `invalid result for ${method}`, ErrorCode.InternalError);
}

/** Validator shared by protocol server and validating clients. */
export const WIRE_PROTOCOL_VALIDATOR: RpcWireValidator = {
  validateRequestParams,
  validateNotificationParams,
  validateResult: validateMethodResult,
};

export function installServerWireValidation(peer: Peer): void {
  peer.setWireValidator(WIRE_PROTOCOL_VALIDATOR);
}

/**
 * Opt-in client-side validation for a `Peer`: validates outgoing params and
 * incoming responses/notifications against the same schema registries.
 */
export function installClientWireValidation(peer: Peer): void {
  peer.setWireValidator(WIRE_PROTOCOL_VALIDATOR);
}

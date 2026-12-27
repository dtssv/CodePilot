// Structural wire validators kept for callers that need boolean predicates.
// Event validation now lives in wireSchemaEvents.ts; the tag set is derived
// from that schema table and pinned against the core Event union by
// test/eventTagDrift.test.ts.

import { EVENT_SCHEMA_TAGS, EventSchema } from "./wireSchemaEvents.js";

/** Event type tags mirrored from core's Event union (types/events.ts). */
export const KNOWN_EVENT_TAGS: ReadonlySet<string> = new Set(EVENT_SCHEMA_TAGS);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Runtime event predicate: full zod event schema, not just a tag check. */
export function isWireEvent(v: unknown): boolean {
  return EventSchema.safeParse(v).success;
}

/** Input-strict: usage accounting with numeric input/output. */
export function isWireUsageInfo(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (typeof v.input !== "number" || typeof v.output !== "number") return false;
  for (const k of ["cacheRead", "cacheWrite", "costUSD"] as const) {
    if (v[k] !== undefined && typeof v[k] !== "number") return false;
  }
  return true;
}

/** Input-strict: question specs with id/question strings and shaped options. */
export function isWireQuestionSpecs(v: unknown): boolean {
  if (!Array.isArray(v)) return false;
  return v.every((q) => {
    if (!isPlainObject(q)) return false;
    if (typeof q.id !== "string" || typeof q.question !== "string") return false;
    if (q.header !== undefined && typeof q.header !== "string") return false;
    if (q.warning !== undefined && typeof q.warning !== "string") return false;
    if (q.multiSelect !== undefined && typeof q.multiSelect !== "boolean") return false;
    if (q.options !== undefined) {
      if (!Array.isArray(q.options)) return false;
      if (!q.options.every((o) => isPlainObject(o) && typeof o.label === "string")) return false;
    }
    return true;
  });
}

/** Diagnostic structural: non-empty plain object (output direction). */
export function isWireObject(v: unknown): boolean {
  return isPlainObject(v) && Object.keys(v).length > 0;
}

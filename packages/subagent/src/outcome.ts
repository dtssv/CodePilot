import { detectDegenerateText } from "@codepilot/context/textDegeneration.js";
import type { Event } from "@codepilot/contracts/events.js";

/** Instruction block appended to the role when an output schema is
 * requested. Overrides the free-text conclusion format. */
export function structuredOutputBlock(schema: Record<string, unknown>): string {
  return `\n\n## Structured Output\n\nYou have been asked to return a STRUCTURED result. Deliver it by calling the \`report_result\` tool exactly once, with the payload in its \`result\` argument. The payload must match this JSON schema:\n\n\`\`\`json\n${JSON.stringify(schema, null, 2)}\n\`\`\`\n\nA non-conforming payload is rejected with the list of violations — fix them and call again. After the tool accepts your result, end your turn with one brief sentence; the tool call carries the result, not your prose. If you cannot complete the work, report \`{"error": "<one-sentence reason>"}\` through the same tool when the schema allows it, or say so in plain text.`;
}

export const STRUCTURED_OUTPUT_FOOTER = `This is your only task. Deliver the result with one report_result tool call matching the schema in your system prompt, then end your turn.`;


// ---------------------------------------------------------------------------
// JSON Schema validation (zero-dependency subset)
// ---------------------------------------------------------------------------

/**
 * Validate a value against the practical JSON Schema subset structured-output
 * contracts actually use: type, properties, required, additionalProperties,
 * items, enum, const, anyOf/oneOf/allOf, and the common min/max scalar bounds.
 * `$ref` resolution is intentionally unsupported — a schema needing it is
 * rejected as unvalidatable rather than silently passed. Errors are
 * path-precise (`items[2].name`) so the model can correct a failed
 * report_result call without re-reading the whole schema.
 */
export function validateAgainstJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  validateNode(value, schema, "", errors);
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function validateNode(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  errors: string[],
): void {
  if (schema.$ref !== undefined) {
    errors.push(`${path || "root"}: schema uses $ref, which structured output does not support`);
    return;
  }
  const here = path || "root";

  if (Array.isArray(schema.enum) && !schema.enum.some((e) => deepEqual(e, value))) {
    errors.push(`${here}: not one of the enum values`);
    return;
  }
  if ("const" in schema && !deepEqual(schema.const, value)) {
    errors.push(`${here}: not the required const value`);
    return;
  }

  if (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf) || Array.isArray(schema.allOf)) {
    for (const [key, mode] of [["anyOf", "any"], ["oneOf", "one"], ["allOf", "all"]] as const) {
      const subs = schema[key] as Array<Record<string, unknown>> | undefined;
      if (!Array.isArray(subs)) continue;
      const matches = subs.filter(
        (sub) => {
          const subErrors: string[] = [];
          validateNode(value, sub, path, subErrors);
          return subErrors.length === 0;
        },
      ).length;
      const pass =
        mode === "any" ? matches >= 1 : mode === "one" ? matches === 1 : matches === subs.length;
      if (!pass) {
        errors.push(`${here}: does not satisfy ${key} (${matches}/${subs.length} branches match)`);
      }
    }
    return;
  }

  const expected = schema.type;
  if (typeof expected === "string") {
    const actual = typeOf(value);
    const numericOk =
      expected === "integer" ? typeof value === "number" && Number.isInteger(value) : actual === expected;
    if (!numericOk) {
      errors.push(`${here}: expected type ${expected}, got ${actual}`);
      return;
    }
  }

  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
    for (const req of (schema.required as string[] | undefined) ?? []) {
      if (!(req in obj)) errors.push(`${here}.${req}: required property missing`);
    }
    for (const [key, sub] of Object.entries(props)) {
      if (key in obj) validateNode(obj[key], sub, `${here}.${key}`, errors);
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in props)) errors.push(`${here}.${key}: additional property not allowed`);
      }
    } else if (typeof schema.additionalProperties === "object") {
      for (const key of Object.keys(obj)) {
        if (!(key in props)) {
          validateNode(obj[key], schema.additionalProperties as Record<string, unknown>, `${here}.${key}`, errors);
        }
      }
    }
  }

  if (Array.isArray(value) && typeof schema.items === "object") {
    const itemsSchema = schema.items as Record<string, unknown>;
    value.forEach((item, i) => validateNode(item, itemsSchema, `${here}[${i}]`, errors));
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${here}: shorter than minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push(`${here}: longer than maxLength ${schema.maxLength}`);
    }
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${here}: below minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${here}: above maximum ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${here}: fewer than minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${here}: more than maxItems ${schema.maxItems}`);
    }
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  if (typeof a === "object") {
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    return (
      ka.length === kb.length &&
      ka.every((k) =>
        deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
      )
    );
  }
  return false;
}

/** Extract a JSON object from the sub-agent's final text. Tolerates leading
 * whitespace, a surrounding ```json fence, and trailing prose. Returns
 * {ok, value} on success or {ok:false, error} on failure. */
export function extractStructuredJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
 // Try direct parse first.
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
 /* fall through */
  }
 // Try a fenced ```json ... ``` block.
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return { ok: true, value: JSON.parse(fenced[1]!.trim()) };
    } catch {
 /* fall through */
    }
  }
 // Try the first {...} balanced span.
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return { ok: true, value: JSON.parse(text.slice(start, end + 1)) };
    } catch {
 /* fall through */
    }
  }
  return { ok: false, error: "no JSON object found in the conclusion" };
}

const NO_FINAL_TEXT = "(sub-agent produced no final text)";

function extractFinalText(events: Event[]): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "message" && e.role === "assistant") {
      const text = e.content
        .filter((b) => b.type === "text")
        .map((b) => (b as { text: string }).text)
        .join("\n")
        .trim();
      if (text) return text;
    }
  }
  return NO_FINAL_TEXT;
}

function extractErrors(events: Event[]): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e.type === "error" && e.message.trim()) out.push(e.message.trim());
  }
  return out;
}

function countSteps(events: Event[]): number {
  let n = 0;
  for (const e of events) if (e.type === "tool_call") n++;
  return n;
}

/**
 * Decide whether a sub-agent run produced a usable conclusion. Soft failures
 * (provider 404, empty stream, aborted mid-turn) surface as `ok: false` so
 * the parent does not keep exploring a failed sub-agent.
 */
export function assessSubagentOutcome(
  events: Event[],
  opts: { degenerationEnabled?: boolean } = {},
): {
  conclusion: string;
  steps: number;
  ok: boolean;
} {
  const steps = countSteps(events);
  const errors = extractErrors(events);
  const text = extractFinalText(events);
  const hasText = text !== NO_FINAL_TEXT;

  // Degenerate output (decoding collapse) is a failure, never a conclusion.
  // Caught before the "has text → ok" path so the garbage is not adopted or
  // fed back to the parent. Guards the incoherent-garbage form. Honours the
  // same enable gate as the live streaming guard, so disabling degeneration
  // detection turns off both checks.
  if (hasText && opts.degenerationEnabled !== false) {
    const degen = detectDegenerateText(text);
    if (degen) {
      return {
        ok: false,
        steps,
        conclusion:
          `### Blocker\n` +
          `Sub-agent output degenerated into repeated noise ` +
          `(the unit ${JSON.stringify(degen.unit)} covers ` +
          `${Math.round(degen.ratio * 100)}% of ${text.length} chars) ` +
          `after ${steps} tool step(s). The model collapsed into a decode loop ` +
          `instead of producing a conclusion — treat this run as failed and ` +
          `retry (optionally with a stronger model or a narrower objective).`,
      };
    }
    // Zero tool steps is a failure for an agentic sub-agent: text without any
    // tool call is an announcement of intent, not a result. Keyed off step
    // count (model- and language-agnostic), not a text-pattern match.
    if (steps === 0) {
      const snippet = text.length > 160 ? `${text.slice(0, 160)}…` : text;
      return {
        ok: false,
        steps,
        conclusion:
          `### Blocker\n` +
          `Sub-agent produced text but took 0 tool steps — it never read, ` +
          `searched, or ran anything, so it did no real work (the output is an ` +
          `announcement of intent, not a finding). Treat this run as failed and ` +
          `retry.\n\nWhat it said:\n${JSON.stringify(snippet)}`,
      };
    }
  }

  if (errors.length > 0 && !hasText) {
    return {
      ok: false,
      steps,
      conclusion:
        `### Blocker\n` +
        `Sub-agent failed before producing a conclusion` +
        (steps === 0 ? " (0 tool steps)." : ` (${steps} tool step(s) before failure).`) +
        `\n\nProvider/runtime errors:\n` +
        errors.map((m) => `- ${m}`).join("\n"),
    };
  }

  if (!hasText) {
    return {
      ok: false,
      steps,
      conclusion:
        `### Blocker\n` +
        `Sub-agent produced no final text` +
        (steps === 0
          ? " and took 0 tool steps — the model likely returned an empty/error response."
          : ` after ${steps} tool step(s).`),
    };
  }

  if (errors.length > 0) {
 // Model recovered enough to write a conclusion; keep ok but append errors
 // so the parent can see transient failures that happened mid-run.
    return {
      ok: true,
      steps,
      conclusion:
        text +
        `\n\n(note: sub-agent also recorded error event(s):\n` +
        errors.map((m) => `- ${m}`).join("\n") +
        `)`,
    };
  }

  return { ok: true, steps, conclusion: text };
}
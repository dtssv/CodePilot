// Declarative plugin-UI component-tree validation. The type vocabulary lives
// in @codepilot/contracts/pluginUi (dependency-free, shared with clients);
// this module is the enforcement half: zod schemas every frame passes before
// the host or any client ever sees it. Plugins produce JSON-only tree
// descriptions inside their isolated worker; the host renders them through a
// registry of the same primitives. The tree carries no functions, no HTML,
// and no arbitrary style — interactivity round-trips as declarative events
// keyed by element, so a hostile or compromised plugin never gains a
// code-execution or markup-injection surface in the host.

import { z } from "zod";
import {
  PLUGIN_UI_MAX_KEY,
  PLUGIN_UI_MAX_DEPTH,
  PLUGIN_UI_MAX_NODES,
  PLUGIN_UI_MAX_OPTIONS,
  PLUGIN_UI_MAX_ROWS,
  PLUGIN_UI_MAX_TEXT,
  PLUGIN_UI_MAX_TREE_BYTES,
  PLUGIN_UI_SCHEMA_VERSION,
  PLUGIN_UI_TONES,
  type PluginUiEvent,
  type PluginUiFrame,
  type PluginUiNode,
  type PluginUiTone,
} from "@codepilot/contracts/pluginUi.js";

export {
  PLUGIN_UI_MAX_DEPTH,
  PLUGIN_UI_MAX_KEY,
  PLUGIN_UI_MAX_NODES,
  PLUGIN_UI_MAX_OPTIONS,
  PLUGIN_UI_MAX_ROWS,
  PLUGIN_UI_MAX_TEXT,
  PLUGIN_UI_MAX_TREE_BYTES,
  PLUGIN_UI_SCHEMA_VERSION,
  type PluginUiEvent,
  type PluginUiFrame,
  type PluginUiNode,
  type PluginUiTone,
};

const text = z.string().max(PLUGIN_UI_MAX_TEXT);
const key = z
  .string()
  .min(1)
  .max(PLUGIN_UI_MAX_KEY)
  .regex(/^[a-zA-Z0-9_-]+$/, "element keys must be letters, digits, underscore or hyphen");

/** Semantic tone palette schema, derived from the shared vocabulary so the
 * schema and the type can never drift apart. */
export const PluginUiToneSchema = z.enum(PLUGIN_UI_TONES as unknown as [PluginUiTone, ...PluginUiTone[]]);

const tone = PluginUiToneSchema.optional();

export const PluginUiNodeSchema: z.ZodType<PluginUiNode> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.strictObject({
      type: z.literal("text"),
      text,
      tone,
      bold: z.boolean().optional(),
    }),
    z.strictObject({ type: z.literal("markdown"), text }),
    z.strictObject({
      type: z.literal("code"),
      text,
      language: z
        .string()
        .max(40)
        .regex(/^[a-zA-Z0-9_+-]*$/, "language must be a plain identifier")
        .optional(),
    }),
    z.strictObject({
      type: z.literal("box"),
      direction: z.enum(["row", "column"]).optional(),
      gap: z.enum(["none", "sm", "md", "lg"]).optional(),
      children: z.array(PluginUiNodeSchema),
    }),
    z.strictObject({
      type: z.literal("card"),
      title: z.string().max(200).optional(),
      tone,
      children: z.array(PluginUiNodeSchema),
    }),
    z.strictObject({
      type: z.literal("table"),
      columns: z
        .array(
          z.strictObject({
            key: z.string().max(80),
            label: z.string().max(200),
          }),
        )
        .min(1)
        .max(24),
      rows: z.array(z.array(z.union([z.string().max(PLUGIN_UI_MAX_TEXT), z.number(), z.boolean(), z.null()])).max(24)).max(PLUGIN_UI_MAX_ROWS),
    }),
    z.strictObject({
      type: z.literal("keyValue"),
      entries: z.array(z.strictObject({ label: z.string().max(200), value: text, tone })).max(100),
    }),
    z.strictObject({
      type: z.literal("progress"),
      label: z.string().max(200).optional(),
      value: z.number().min(0).max(1).optional(),
    }),
    z.strictObject({
      type: z.literal("button"),
      key,
      label: z.string().min(1).max(120),
      tone: z.enum(["default", "primary", "danger"]).optional(),
      disabled: z.boolean().optional(),
    }),
    z.strictObject({
      type: z.literal("form"),
      key,
      submitLabel: z.string().max(120).optional(),
      children: z.array(PluginUiNodeSchema),
    }),
    z.strictObject({
      type: z.literal("input"),
      key,
      label: z.string().max(200).optional(),
      value: z.string().max(PLUGIN_UI_MAX_TEXT).optional(),
      placeholder: z.string().max(200).optional(),
      multiline: z.boolean().optional(),
    }),
    z.strictObject({
      type: z.literal("select"),
      key,
      label: z.string().max(200).optional(),
      options: z
        .array(
          z.strictObject({
            value: z.string().max(500),
            label: z.string().max(200),
          }),
        )
        .min(1)
        .max(PLUGIN_UI_MAX_OPTIONS),
      value: z.string().max(500).optional(),
    }),
  ]),
) as z.ZodType<PluginUiNode>;

export const PluginUiFrameSchema: z.ZodType<PluginUiFrame> = z.strictObject({
  v: z.literal(PLUGIN_UI_SCHEMA_VERSION),
  panelId: key,
  title: z.string().max(200).optional(),
  root: PluginUiNodeSchema,
});

export const PluginUiEventSchema: z.ZodType<PluginUiEvent> = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("press"), key }),
  z.strictObject({
    type: z.literal("submit"),
    key,
    values: z.record(z.string().max(PLUGIN_UI_MAX_KEY), z.string().max(PLUGIN_UI_MAX_TEXT)),
  }),
]) as z.ZodType<PluginUiEvent>;

export type UiValidationFailure = { ok: false; reason: string };
export type UiValidationSuccess = { ok: true; frame: PluginUiFrame };

function countNodes(node: PluginUiNode, depth: number, budget: { nodes: number; maxDepth: number }): void {
  budget.nodes += 1;
  if (depth > budget.maxDepth) budget.maxDepth = depth;
  if ("children" in node && Array.isArray(node.children)) {
    for (const child of node.children) countNodes(child, depth + 1, budget);
  }
}

/** Validate one frame beyond the structural schema: size caps, key
 * uniqueness, and the input/select parentage rule.
 *
 * Inputs and selects are legal only inside a form. A standalone text input
 * has an editing lifecycle (partial input, commit timing) whose honest
 * semantics would force ordering guarantees into the event channel; inside a
 * form the submit event carries every value atomically, which keeps the
 * host-to-worker channel free of ordering hazards. */
export function validatePluginUiFrame(input: unknown): UiValidationSuccess | UiValidationFailure {
  const parsed = PluginUiFrameSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    return { ok: false, reason: `invalid UI frame: ${issues}` };
  }
  let bytes: number;
  try {
    bytes = JSON.stringify(parsed.data).length;
  } catch {
    return { ok: false, reason: "UI frame is not JSON-serializable" };
  }
  if (bytes > PLUGIN_UI_MAX_TREE_BYTES) {
    return {
      ok: false,
      reason: `UI frame is ${bytes} bytes — the cap is ${PLUGIN_UI_MAX_TREE_BYTES}`,
    };
  }
  const budget = { nodes: 0, maxDepth: 0 };
  countNodes(parsed.data.root, 1, budget);
  if (budget.nodes > PLUGIN_UI_MAX_NODES) {
    return {
      ok: false,
      reason: `UI frame has ${budget.nodes} nodes — the cap is ${PLUGIN_UI_MAX_NODES}`,
    };
  }
  if (budget.maxDepth > PLUGIN_UI_MAX_DEPTH) {
    return {
      ok: false,
      reason: `UI frame nests ${budget.maxDepth} deep — the cap is ${PLUGIN_UI_MAX_DEPTH}`,
    };
  }

  const keys = new Set<string>();
  let parentageError: string | null = null;
  const walk = (node: PluginUiNode, insideForm: boolean): void => {
    if ("key" in node && typeof node.key === "string") {
      if (keys.has(node.key)) {
        parentageError ??= `duplicate element key "${node.key}" — keys route events and must be unique per panel`;
      }
      keys.add(node.key);
    }
    if ((node.type === "input" || node.type === "select") && !insideForm) {
      parentageError ??= `${node.type} "${node.key}" sits outside a form — input/select are legal only inside a form so submission carries every value atomically`;
    }
    if ("children" in node && Array.isArray(node.children)) {
      for (const child of node.children) walk(child, insideForm || node.type === "form");
    }
  };
  walk(parsed.data.root, false);
  if (parentageError) return { ok: false, reason: parentageError };

  return { ok: true, frame: parsed.data };
}

/** Validate an inbound interaction event structurally. The host mediates
 * before forwarding to the worker: malformed events die at the boundary. */
export function validatePluginUiEvent(input: unknown): { ok: true; event: PluginUiEvent } | UiValidationFailure {
  const parsed = PluginUiEventSchema.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    return { ok: false, reason: `invalid UI event: ${issues}` };
  }
  return { ok: true, event: parsed.data };
}

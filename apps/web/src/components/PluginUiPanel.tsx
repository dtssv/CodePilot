// Plugin-UI panel renderer: the host half of the declarative component-tree
// contract. Every frame arrived here already validated by the session's
// mediation layer — this renderer still treats the tree as data only: it
// produces React elements structurally, never interprets HTML, never evals,
// and routes markdown through the same safe pipeline assistant messages use.
// Interaction events leave as declarative facts (element key + committed
// values); no callback or host object ever crosses into plugin hands.

import { useEffect, useState, type ReactNode } from "react";
import type {
  PluginUiEvent,
  PluginUiFrame,
  PluginUiNode,
  PluginUiTone,
} from "@codepilot/contracts/pluginUi.js";

import { Markdown } from "./Markdown.js";
import { HighlightedCode } from "./HighlightedCode.js";

const TONE_TEXT: Record<PluginUiTone, string> = {
  default: "text-[var(--color-ink)]",
  dim: "text-[var(--color-ink-faint)]",
  accent: "text-[var(--color-accent)]",
  success: "text-[var(--color-add)]",
  warning: "text-[var(--color-warn)]",
  error: "text-[var(--color-remove)]",
};

const TONE_BORDER: Record<PluginUiTone, string> = {
  default: "border-[var(--color-edge-subtle)]",
  dim: "border-[var(--color-edge-subtle)]",
  accent: "border-[var(--color-accent)]",
  success: "border-[var(--color-add)]",
  warning: "border-[var(--color-warn)]",
  error: "border-[var(--color-remove)]",
};

const GAP: Record<string, string> = {
  none: "gap-0",
  sm: "gap-1.5",
  md: "gap-3",
  lg: "gap-5",
};

interface RenderCtx {
  /** Post one declarative event to the owning plugin through the host. */
  emit: (event: PluginUiEvent) => void;
}

/** Inputs/selects are legal only inside a form — the contract validator
 * enforces this — and the form keeps their uncommitted values locally.
 * Submission is atomic: one event carries every value, so the host-to-worker
 * channel never depends on keystroke ordering. The worker's frame replace
 * re-seeds local values wholesale: state ownership stays on the plugin side,
 * and a pushed frame is the truth. */
function collectFieldKeys(node: PluginUiNode, out: Map<string, string>): void {
  if (node.type === "input") out.set(node.key, node.value ?? "");
  if (node.type === "select") out.set(node.key, node.value ?? node.options[0]?.value ?? "");
  if ("children" in node && Array.isArray(node.children)) {
    for (const child of node.children) collectFieldKeys(child, out);
  }
}

function FormScope({
  node,
  ctx,
}: {
  node: Extract<PluginUiNode, { type: "form" }>;
  ctx: RenderCtx;
}): React.ReactElement {
  const seed = (): Map<string, string> => {
    const out = new Map<string, string>();
    for (const child of node.children) collectFieldKeys(child, out);
    return out;
  };
  const [values, setValues] = useState(seed);
  // Frame replaces re-seed: the worker only pushes when its truth changed,
  // and local uncommitted edits are by definition not the truth.
  useEffect(() => {
    setValues(seed());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node]);

  const formCtx: RenderCtx = {
    emit: ctx.emit,
  };
  const setField = (key: string, value: string): void => {
    setValues((prev) => {
      const next = new Map(prev);
      next.set(key, value);
      return next;
    });
  };

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(ev) => {
        ev.preventDefault();
        ctx.emit({
          type: "submit",
          key: node.key,
          values: Object.fromEntries(values),
        });
      }}
    >
      {node.children.map((child, i) => (
        <NodeView key={i} node={child} ctx={formCtx} fieldValues={values} setField={setField} />
      ))}
      <div className="flex justify-end">
        <button
          type="submit"
          className="rounded-md bg-[var(--color-accent-strong)] px-3 py-1 text-[12px] font-medium text-[var(--color-accent-fg)] hover:opacity-90"
        >
          {node.submitLabel ?? "Submit"}
        </button>
      </div>
    </form>
  );
}

function NodeView({
  node,
  ctx,
  fieldValues,
  setField,
}: {
  node: PluginUiNode;
  ctx: RenderCtx;
  fieldValues?: Map<string, string>;
  setField?: (key: string, value: string) => void;
}): ReactNode {
  switch (node.type) {
    case "text":
      return (
        <span className={`text-[13px] leading-relaxed ${TONE_TEXT[node.tone ?? "default"]} ${node.bold ? "font-semibold" : ""}`}>
          {node.text}
        </span>
      );
    case "markdown":
      return (
        <div className="min-w-0">
          <Markdown text={node.text} final />
        </div>
      );
    case "code":
      return (
        <div className="overflow-auto rounded-md border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] text-[12px]">
          <HighlightedCode code={node.text} lang={node.language} />
        </div>
      );
    case "box":
      return (
        <div className={`flex ${node.direction === "row" ? "flex-row items-start" : "flex-col"} ${GAP[node.gap ?? "md"]}`}>
          {node.children.map((child, i) => (
            <NodeView key={i} node={child} ctx={ctx} fieldValues={fieldValues} setField={setField} />
          ))}
        </div>
      );
    case "card":
      return (
        <div className={`rounded-lg border ${TONE_BORDER[node.tone ?? "default"]} bg-[var(--color-surface-raised)] px-3 py-2`}>
          {node.title !== undefined && (
            <div className="mb-1.5 text-[12px] font-semibold text-[var(--color-ink-dim)]">{node.title}</div>
          )}
          <div className="flex flex-col gap-2">
            {node.children.map((child, i) => (
              <NodeView key={i} node={child} ctx={ctx} fieldValues={fieldValues} setField={setField} />
            ))}
          </div>
        </div>
      );
    case "table":
      return (
        <div className="overflow-auto rounded-md border border-[var(--color-edge-subtle)]">
          <table className="w-full border-collapse text-[12px]">
            <thead>
              <tr>
                {node.columns.map((col) => (
                  <th
                    key={col.key}
                    className="border-b border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-2 py-1 text-left font-medium text-[var(--color-ink-dim)]"
                  >
                    {col.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {node.rows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td key={ci} className="border-b border-[var(--color-edge-subtle)] px-2 py-1 text-[var(--color-ink)]">
                      {cell === null ? "" : String(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "keyValue":
      return (
        <div className="flex flex-col gap-1">
          {node.entries.map((entry, i) => (
            <div key={i} className="flex items-baseline gap-2 text-[12.5px]">
              <span className="shrink-0 text-[var(--color-ink-faint)]">{entry.label}</span>
              <span className={`min-w-0 break-all font-mono ${TONE_TEXT[entry.tone ?? "default"]}`}>{entry.value}</span>
            </div>
          ))}
        </div>
      );
    case "progress":
      return (
        <div className="flex items-center gap-2">
          <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--color-surface-sunken)]">
            <div
              className="h-full rounded-full bg-[var(--color-accent)] transition-all"
              style={{ width: `${Math.round((node.value ?? 0) * 100)}%` }}
            />
          </div>
          {node.label !== undefined && (
            <span className="shrink-0 text-[11px] text-[var(--color-ink-faint)]">{node.label}</span>
          )}
        </div>
      );
    case "button": {
      const palette =
        node.tone === "primary"
          ? "bg-[var(--color-accent-strong)] text-[var(--color-accent-fg)] hover:opacity-90"
          : node.tone === "danger"
            ? "bg-[var(--color-remove-dim)] text-[var(--color-remove)] hover:bg-[var(--color-remove)] hover:text-white"
            : "border border-[var(--color-edge)] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)]";
      return (
        <button
          type="button"
          disabled={node.disabled === true}
          onClick={() => ctx.emit({ type: "press", key: node.key })}
          className={`self-start rounded-md px-3 py-1 text-[12px] font-medium disabled:opacity-40 ${palette}`}
        >
          {node.label}
        </button>
      );
    }
    case "form":
      return <FormScope node={node} ctx={ctx} />;
    case "input": {
      const value = fieldValues?.get(node.key) ?? node.value ?? "";
      return (
        <label className="flex flex-col gap-1">
          {node.label !== undefined && (
            <span className="text-[11px] font-medium text-[var(--color-ink-faint)]">{node.label}</span>
          )}
          {node.multiline === true ? (
            <textarea
              value={value}
              placeholder={node.placeholder}
              rows={3}
              onChange={(ev) => setField?.(node.key, ev.target.value)}
              className="rounded-md border border-[var(--color-edge)] bg-[var(--color-surface-sunken)] px-2 py-1 text-[12.5px] text-[var(--color-ink)] outline-none focus:border-[var(--color-accent)]"
            />
          ) : (
            <input
              value={value}
              placeholder={node.placeholder}
              onChange={(ev) => setField?.(node.key, ev.target.value)}
              className="rounded-md border border-[var(--color-edge)] bg-[var(--color-surface-sunken)] px-2 py-1 text-[12.5px] text-[var(--color-ink)] outline-none focus:border-[var(--color-accent)]"
            />
          )}
        </label>
      );
    }
    case "select": {
      const value = fieldValues?.get(node.key) ?? node.value ?? node.options[0]?.value ?? "";
      return (
        <label className="flex flex-col gap-1">
          {node.label !== undefined && (
            <span className="text-[11px] font-medium text-[var(--color-ink-faint)]">{node.label}</span>
          )}
          <select
            value={value}
            onChange={(ev) => setField?.(node.key, ev.target.value)}
            className="rounded-md border border-[var(--color-edge)] bg-[var(--color-surface-sunken)] px-2 py-1 text-[12.5px] text-[var(--color-ink)] outline-none focus:border-[var(--color-accent)]"
          >
            {node.options.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </label>
      );
    }
  }
}

/** One anchored plugin panel: frame title bar + the rendered tree. */
export function PluginUiPanel({
  plugin,
  frame,
  onEvent,
}: {
  plugin: string;
  frame: PluginUiFrame;
  onEvent: (event: PluginUiEvent) => void;
}): React.ReactElement {
  return (
    <div className="rounded-xl border border-[var(--color-edge-subtle)] bg-[var(--color-surface)] shadow-sm">
      <div className="flex items-center gap-2 border-b border-[var(--color-edge-subtle)] px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-[var(--color-ink-dim)]">
          {frame.title ?? frame.panelId}
        </span>
        <span className="shrink-0 rounded bg-[var(--color-surface-sunken)] px-1.5 py-0.5 text-[10px] text-[var(--color-ink-faint)]">
          {plugin}
        </span>
      </div>
      <div className="px-3 py-2">
        <NodeView node={frame.root} ctx={{ emit: onEvent }} />
      </div>
    </div>
  );
}

/** The session-scoped panel stack: every live plugin panel, newest frame
 * each, in insertion order. The event post is fire-and-forget — interaction
 * events are declarative facts with no meaningful answer for the user
 * gesture that produced them. */
export function PluginUiPanelStack({
  panels,
  postEvent,
}: {
  panels: Record<string, { plugin: string; panelId: string; frame: PluginUiFrame }>;
  postEvent: (plugin: string, panelId: string, event: PluginUiEvent) => void;
}): React.ReactElement {
  return (
    <div className="mb-3 flex flex-col gap-2">
      {Object.entries(panels).map(([key, panel]) => (
        <PluginUiPanel
          key={key}
          plugin={panel.plugin}
          frame={panel.frame}
          onEvent={(event) => postEvent(panel.plugin, panel.panelId, event)}
        />
      ))}
    </div>
  );
}

// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
import {
  buildSideBySideRows,
  buildUnifiedRows,
  clampDiffFileIndex,
  cycleDiffFileIndex,
  type DiffModel,
  type DiffSpan,
  parseUnifiedPreview,
} from "@codepilot/ui-kit";
import { useState } from "react";
import { t } from "../i18n.js";
import type { DiffHunk, DiffLine, FileChange } from "../state/diff.js";

const LINE_STYLES: Record<DiffLine["kind"], string> = {
  add: "bg-[var(--color-add-dim)] text-[var(--color-add)]",
  remove: "bg-[var(--color-remove-dim)] text-[var(--color-remove)]",
  context: "text-[var(--color-ink-dim)]",
  meta: "text-[var(--color-ink-faint)] italic",
};

const SIDE_STYLES: Record<"add" | "remove" | "context" | "meta", string> = {
  add: "bg-[var(--color-add-dim)] text-[var(--color-add)]",
  remove: "bg-[var(--color-remove-dim)] text-[var(--color-remove)]",
  context: "text-[var(--color-ink-dim)]",
  meta: "text-[var(--color-ink-faint)] italic",
};

const OPERATION_LABELS: Record<FileChange["operation"], string> = {
  write: "Wrote",
  edit: "Edit",
  patch: "Patch",
};

function hunkModel(change: FileChange, hunk: DiffHunk): DiffModel {
  const body = hunk.lines
    .map((line) => {
      if (line.kind === "add") return `+${line.text}`;
      if (line.kind === "remove") return `-${line.text}`;
      if (line.kind === "meta") return `… ${line.text}`;
      return ` ${line.text}`;
    })
    .join("\n");
  return parseUnifiedPreview(`--- a/${change.path}\n+++ b/${change.path}\n@@\n${body}`, change.path);
}

function DiffSpans({ spans, side }: { spans: readonly DiffSpan[]; side: "unified" | "left" | "right" }): React.ReactElement {
  return (
    <>
      {spans.map((span, i) => {
        const highlight =
          span.kind === "add" && side !== "left"
            ? "bg-[var(--color-add)]/25 font-semibold"
            : span.kind === "del" && side !== "right"
              ? "bg-[var(--color-remove)]/25 font-semibold"
              : undefined;
        return (
          <span key={i} className={highlight}>
            {span.text}
          </span>
        );
      })}
    </>
  );
}

function UnifiedHunk({ hunk, model }: { hunk: DiffHunk; model: DiffModel }): React.ReactElement {
  const rows = buildUnifiedRows(model).filter((row) => row.kind !== "meta");
  if (rows.length === 0)
    return <div className="px-3 py-2 text-xs text-[var(--color-ink-dim)]">{t("This tool's payload is not rendered as a diff; see the raw input below.")}</div>;
  return (
    <>
      {hunk.label && <div className="bg-[var(--color-surface-sunken)] px-3 py-1 text-[11px] text-[var(--color-ink-dim)]">{hunk.label}</div>}
      <pre className="max-h-80 overflow-auto px-0 py-1 text-[12px] leading-5">
        {rows.map((row, i) => (
          <div key={i} className={`px-3 ${LINE_STYLES[row.kind]}`}>
            <span className="select-none opacity-60">{row.prefix}</span>
            <DiffSpans spans={row.line.spans} side="unified" />
          </div>
        ))}
      </pre>
    </>
  );
}

function SideBySideHunk({ hunk, model }: { hunk: DiffHunk; model: DiffModel }): React.ReactElement {
  const rows = buildSideBySideRows(model);
  if (rows.length === 0)
    return <div className="px-3 py-2 text-xs text-[var(--color-ink-dim)]">{t("This tool's payload is not rendered as a diff; see the raw input below.")}</div>;
  return (
    <>
      {hunk.label && <div className="bg-[var(--color-surface-sunken)] px-3 py-1 text-[11px] text-[var(--color-ink-dim)]">{hunk.label}</div>}
      <div className="max-h-80 overflow-auto py-1 font-mono text-[12px] leading-5">
        {rows.map((row, i) => {
          if (row.kind === "meta") {
            return (
              <div key={i} className={`px-3 ${SIDE_STYLES.meta}`}>
                {row.meta?.text ?? ""}
              </div>
            );
          }
          const left = row.left;
          const right = row.right;
          return (
            <div key={i} className="grid grid-cols-2">
              <div className={`flex min-w-0 px-2 ${left ? SIDE_STYLES[left.kind === "remove" ? "remove" : "context"] : ""}`}>
                <span className="mr-2 w-8 shrink-0 select-none text-right text-[11px] opacity-50">{left?.lineNo ?? ""}</span>
                <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-pre">
                  {left ? (
                    <>
                      <span className="select-none opacity-60">{left.kind === "remove" ? "- " : "  "}</span>
                      <DiffSpans spans={left.spans} side="left" />
                    </>
                  ) : null}
                </span>
              </div>
              <div
                className={`flex min-w-0 border-l border-[var(--color-edge-subtle)] px-2 ${right ? SIDE_STYLES[right.kind === "add" ? "add" : "context"] : ""}`}
              >
                <span className="mr-2 w-8 shrink-0 select-none text-right text-[11px] opacity-50">{right?.lineNo ?? ""}</span>
                <span className="min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-pre">
                  {right ? (
                    <>
                      <span className="select-none opacity-60">{right.kind === "add" ? "+ " : "  "}</span>
                      <DiffSpans spans={right.spans} side="right" />
                    </>
                  ) : null}
                </span>
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}

/**
 * Renders what a file-mutating tool call intends to change. Not a computed
 * diff — for `edit_file` these are the exact search/replace texts the agent
 * submitted, which is what a reviewer needs to see before approving.
 */
export function DiffBlock({ change, onOpenPath }: { change: FileChange; onOpenPath?: (path: string) => void }): React.ReactElement {
  const [mode, setMode] = useState<"unified" | "side-by-side">("unified");
  const [fileIndex, setFileIndex] = useState(0);
  const files = change.files ?? [];
  const selected = files.length > 0 ? files[clampDiffFileIndex(fileIndex, files.length)] : undefined;
  const matching = selected ? change.hunks.filter((hunk) => hunk.label === selected.path || hunk.label?.startsWith(`${selected.path} — `)) : [];
  const visibleHunks = selected && files.length > 1 && matching.length > 0 ? matching : change.hunks;
  const models = new Map<DiffHunk, DiffModel>();
  for (const hunk of visibleHunks) models.set(hunk, hunkModel(change, hunk));

  return (
    <div role="region" aria-label={`${t("Diff view")}: ${change.path}`} className="overflow-hidden rounded-sm border border-[var(--color-edge-subtle)]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 bg-[var(--color-surface-raised)] px-3 py-1.5 text-xs">
        <div className="flex min-w-0 grow basis-40 items-center gap-1.5">
          {onOpenPath ? (
            <button
              type="button"
              className="min-w-0 max-w-full truncate text-left font-mono text-[var(--color-ink-dim)] underline-offset-2 hover:underline"
              title={change.path}
              onClick={() => onOpenPath(selected?.path ?? change.path)}
            >
              {change.path}
            </button>
          ) : (
            <span className="min-w-0 max-w-full truncate font-mono text-[var(--color-ink)]" title={change.path}>
              {change.path}
            </span>
          )}
          <span className="shrink-0 rounded-sm bg-[var(--color-surface-sunken)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--color-ink-dim)]">
            {t(OPERATION_LABELS[change.operation])}
          </span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <div className="flex shrink-0 gap-1.5 font-mono text-[11px] whitespace-nowrap">
            {change.added > 0 && <span className="text-[var(--color-add)]">+{change.added}</span>}
            {change.removed > 0 && <span className="text-[var(--color-remove)]">−{change.removed}</span>}
          </div>
          <button
            type="button"
            onClick={() => setMode((current) => (current === "unified" ? "side-by-side" : "unified"))}
            className="shrink-0 rounded-sm border border-[var(--color-edge-subtle)] px-2 py-0.5 text-[11px] whitespace-nowrap text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
            title={t("Diff view")}
            aria-label={t("Diff view")}
            aria-pressed={mode === "side-by-side"}
          >
            {mode === "unified" ? t("Side by side") : t("Unified")}
          </button>
          {change.truncated && <span className="shrink-0 text-[11px] text-[var(--color-ink-faint)]">{t("(truncated)")}</span>}
        </div>
      </div>
      {files.length > 1 && (
        <div className="flex items-center gap-1 border-t border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-3 py-1 text-[11px]">
          <button
            type="button"
            aria-label={t("Previous file")}
            onClick={() => setFileIndex((i) => cycleDiffFileIndex(i, -1, files.length))}
            className="px-1 text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
          >
            ‹
          </button>
          <span className="truncate font-mono text-[var(--color-ink-dim)]">
            {selected?.path} ({clampDiffFileIndex(fileIndex, files.length) + 1}/{files.length})
          </span>
          <button
            type="button"
            aria-label={t("Next file")}
            onClick={() => setFileIndex((i) => cycleDiffFileIndex(i, 1, files.length))}
            className="px-1 text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
          >
            ›
          </button>
        </div>
      )}
      {visibleHunks.length === 0 ? (
        <div className="px-3 py-2 text-xs text-[var(--color-ink-dim)]">{t("This tool's payload is not rendered as a diff; see the raw input below.")}</div>
      ) : (
        visibleHunks.map((hunk, hi) => (
          <div key={hi} className="border-t border-[var(--color-edge)] first:border-t-0">
            {mode === "unified" ? <UnifiedHunk hunk={hunk} model={models.get(hunk)!} /> : <SideBySideHunk hunk={hunk} model={models.get(hunk)!} />}
          </div>
        ))
      )}
    </div>
  );
}

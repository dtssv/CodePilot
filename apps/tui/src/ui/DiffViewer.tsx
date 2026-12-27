// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
/**
 * `/diff` review overlay: file list with +/- counts, per-file unified or
 * side-by-side review with inline word highlights. Keyboard-first like
 * ToolViewer: ↑↓/jk move, Enter open, [ ] switch files, s toggle split view,
 * a ask (attach the file to the next prompt), esc back/close. Display lines
 * are pre-wrapped/clipped so the overlay height is exact — the same constraint
 * as ToolViewer (Ink reprints the screen otherwise).
 */

import {
  clampDiffFileIndex,
  cycleDiffFileIndex,
  type DiffModel,
  type DiffViewMode,
  diffFileIndexByPath,
  diffFileLabel,
  diffFileTags,
  diffTotals,
} from "@codepilot/ui-kit";
import { Box, useInput } from "ink";
import React from "react";
import { t } from "../i18n.js";
import { type DiffFileSection, hunkLines } from "./diffParse.js";
import { buildDiffDisplayLines, type DiffCellKind, type DiffDisplayCell, type DiffDisplayLine, type DiffSegment } from "./diffViewerLines.js";
import { isEscape } from "./keys.js";
import { Text } from "./safeText.js";
import { textWidth, truncateToWidth, wrapLine } from "./textWidth.js";
import { color, glyph } from "./theme.js";

export interface DiffViewerProps {
  sections: readonly DiffFileSection[];
  /** Git branch label for the header, when known. */
  branch?: string;
  width: number;
  /** Total rows the overlay may use, including header and footer. */
  height: number;
  /** Initial file path to focus (from `/diff <path>`), when given. */
  initialPath?: string | undefined;
  onClose: () => void;
  /** `a` on a file: hand its path and diff body back so the caller can prime
   * the composer with the actual changes under review. */
  onAsk: (path: string, diff: string) => void;
}

interface ViewLine {
  text: string;
  color?: string;
  bg?: string;
  bold?: boolean;
}

function diffLineStyle(line: string): { color?: string; bg?: string } {
  if (line.startsWith("++") || line.startsWith("---")) return { color: color.faint };
  if (line.startsWith("+")) return { color: color.add, bg: color.diffAddedBg };
  if (line.startsWith("-")) return { color: color.remove, bg: color.diffRemovedBg };
  if (line.startsWith("@@")) return { color: color.diffHunk };
  if (line.startsWith("diff --git")) return { color: color.accent };
  return {};
}

function pushWrapped(out: ViewLine[], text: string, width: number, style: Omit<ViewLine, "text"> = {}, indent = ""): void {
  for (const logical of text.split("\n")) {
    for (const piece of wrapLine(logical, width - indent.length)) out.push({ text: indent + piece, ...style });
  }
}

/** All display lines for one file: its hunks, colored by sign. */
export function fileDiffLines(section: DiffFileSection, width: number): ViewLine[] {
  const out: ViewLine[] = [];
  const hunks = hunkLines(section);
  if (hunks.length === 0) {
    if (section.isNew)
      out.push({
        text: `  ${t("(new file — no hunk body in diff)")}`,
        color: color.faint,
      });
    else out.push({ text: `  ${t("(binary or empty diff)")}`, color: color.faint });
    return out;
  }
  for (const line of hunks) {
    pushWrapped(out, line, width, diffLineStyle(line), "  ");
  }
  return out;
}

function fileRowLine(section: DiffFileSection, width: number): string {
  const model = section.model;
  const label = diffFileLabel(model.path !== undefined ? model : { ...model, path: section.path, oldPath: section.oldPath });
  const tags = diffFileTags(model)
    .filter((tag) => tag === "new" || tag === "deleted" || tag === "binary")
    .map((tag) => (tag === "deleted" ? "del" : tag))
    .join(" ");
  const tag = tags.length > 0 ? ` ${tags}` : "";
  const counts = `+${model.added} -${model.removed}`;
  return truncateToWidth(`${label}${tag}  ${counts}`, width);
}

function segmentStyle(segment: DiffSegment, cellKind: DiffCellKind): { color?: string; bold?: boolean; underline?: boolean; backgroundColor?: string } {
  if (segment.kind === "line-no") return { color: color.faint };
  if (segment.kind === "meta") return { color: color.faint };
  if (segment.kind === "add") return { color: color.add, bold: true, backgroundColor: color.diffAddedBg };
  if (segment.kind === "del") return { color: color.remove, bold: true, backgroundColor: color.diffRemovedBg };
  if (cellKind === "add") return { color: color.add };
  if (cellKind === "remove") return { color: color.remove };
  return {};
}

function CellText({ cell, width }: { cell: DiffDisplayCell; width: number }): React.ReactElement {
  const base =
    cell.kind === "add"
      ? { color: color.add, backgroundColor: color.diffAddedBg }
      : cell.kind === "remove"
        ? { color: color.remove, backgroundColor: color.diffRemovedBg }
        : cell.kind === "meta"
          ? { color: color.faint }
          : {};
  const pad = Math.max(0, width - textWidth(cell.text));
  return (
    <Text color={base.color} backgroundColor={base.backgroundColor} wrap="truncate-end">
      {cell.segments.map((segment, i) => (
        <Text key={i} {...segmentStyle(segment, cell.kind)}>
          {segment.text}
        </Text>
      ))}
      {base.backgroundColor && pad > 0 ? " ".repeat(pad) : null}
    </Text>
  );
}

function DisplayLine({ line }: { line: DiffDisplayLine }): React.ReactElement {
  if (line.kind === "unified") {
    const cell = line.cells[0]!;
    return <CellText cell={cell} width={cell.width} />;
  }
  if (line.cells.length === 1) {
    const cell = line.cells[0]!;
    return <CellText cell={cell} width={cell.width} />;
  }
  const [left, right] = line.cells as [DiffDisplayCell, DiffDisplayCell];
  return (
    <Box flexDirection="row">
      <Box width={left.width} flexShrink={0}>
        <CellText cell={left} width={left.width} />
      </Box>
      <Text color={color.faint}> │ </Text>
      <Box width={right.width} flexShrink={0}>
        <CellText cell={right} width={right.width} />
      </Box>
    </Box>
  );
}

export function DiffViewer(props: DiffViewerProps): React.ReactElement {
  const { sections, width, height, onClose, onAsk } = props;
  const models = React.useMemo(() => sections.map((section) => section.model), [sections]);
  const initialIndex = props.initialPath ? diffFileIndexByPath(models, props.initialPath) : 0;
  const [selected, setSelected] = React.useState(clampDiffFileIndex(initialIndex < 0 ? 0 : initialIndex, sections.length));
  const [openIndex, setOpenIndex] = React.useState<number | null>(initialIndex >= 0 && props.initialPath ? initialIndex : null);
  const [scroll, setScroll] = React.useState(0);
  const [viewMode, setViewMode] = React.useState<DiffViewMode>("unified");
  const inner = Math.max(20, width - 2);
  const contentWidth = Math.max(10, inner - 2);
  const body = Math.max(3, height - 3);

  const open = openIndex !== null ? sections[openIndex] : undefined;
  const openModel: DiffModel | undefined = open?.model;
  const displayLines = React.useMemo(() => (openModel ? buildDiffDisplayLines(openModel, viewMode, contentWidth) : []), [openModel, viewMode, contentWidth]);
  const maxScroll = Math.max(0, displayLines.length - body);

  useInput((ch, key) => {
    if (open && openIndex !== null) {
      const page = Math.max(1, body - 1);
      if (isEscape(ch, key) || key.leftArrow || ch === "q") {
        setOpenIndex(null);
        setScroll(0);
      } else if (ch === "a") {
        onAsk(open.path, hunkLines(open).join("\n"));
      } else if (ch === "s" || ch === "v") {
        setViewMode((mode) => (mode === "unified" ? "side-by-side" : "unified"));
        setScroll((s) => Math.min(s, Math.max(0, displayLines.length - body)));
      } else if (ch === "[") {
        const next = cycleDiffFileIndex(openIndex, -1, sections.length);
        setOpenIndex(next);
        setSelected(next);
        setScroll(0);
      } else if (ch === "]") {
        const next = cycleDiffFileIndex(openIndex, 1, sections.length);
        setOpenIndex(next);
        setSelected(next);
        setScroll(0);
      } else if (key.upArrow || ch === "k") setScroll((s) => Math.max(0, s - 1));
      else if (key.downArrow || ch === "j") setScroll((s) => Math.min(maxScroll, s + 1));
      else if (key.pageUp || ch === "b") setScroll((s) => Math.max(0, s - page));
      else if (key.pageDown || ch === " ") setScroll((s) => Math.min(maxScroll, s + page));
      else if (ch === "g") setScroll(0);
      else if (ch === "G") setScroll(maxScroll);
      return;
    }
    if (isEscape(ch, key) || ch === "q") onClose();
    else if (ch === "a" && sections[selected]) {
      const s = sections[selected]!;
      onAsk(s.path, hunkLines(s).join("\n"));
    } else if (key.upArrow || ch === "k") setSelected((i) => clampDiffFileIndex(i - 1, sections.length));
    else if (key.downArrow || ch === "j") setSelected((i) => clampDiffFileIndex(i + 1, sections.length));
    else if (key.pageUp) setSelected((i) => clampDiffFileIndex(i - body, sections.length));
    else if (key.pageDown) setSelected((i) => clampDiffFileIndex(i + body, sections.length));
    else if (ch === "g") setSelected(0);
    else if (ch === "G") setSelected(clampDiffFileIndex(sections.length - 1, sections.length));
    else if ((key.return || key.rightArrow) && sections[selected]) {
      setOpenIndex(selected);
      setScroll(0);
    }
  });

  if (open && openModel) {
    const top = Math.min(scroll, maxScroll);
    const view = displayLines.slice(top, top + body);
    const pct = displayLines.length <= body ? "all" : `${Math.round(((top + view.length) / displayLines.length) * 100)}%`;
    const tags = diffFileTags(openModel);
    const tagText = tags.length > 0 ? ` · ${tags.join(" ")}` : "";
    return (
      <Box flexDirection="column" height={height}>
        <Text color={color.accent} bold wrap="truncate-end">
          {truncateToWidth(
            `${glyph.logo} ${t("Diff")} · ${diffFileLabel(openModel.path !== undefined ? openModel : { ...openModel, path: open.path, oldPath: open.oldPath })}${tagText}  +${openModel.added} -${openModel.removed} · ${viewMode === "side-by-side" ? t("split") : t("unified")}`,
            inner,
          )}
        </Text>
        <Box flexDirection="column" height={body} paddingLeft={1}>
          {view.map((line, i) => (
            <Box key={top + i} height={1}>
              <DisplayLine line={line} />
            </Box>
          ))}
        </Box>
        <Text color={color.edge}>{"─".repeat(Math.min(inner, 120))}</Text>
        <Text color={color.faint} wrap="truncate-end">
          {t("↑↓/jk scroll · [ ] file · s split · g/G top/bottom · a ask · esc back · {pct}", { pct })}
        </Text>
      </Box>
    );
  }

  const total = diffTotals(models);
  const first = Math.max(0, Math.min(selected - Math.floor(body / 2), Math.max(0, sections.length - body)));
  const visible = sections.slice(first, first + body);
  return (
    <Box flexDirection="column" height={height}>
      <Text color={color.accent} bold>
        {glyph.logo} {t("Working tree changes")}
        {props.branch ? ` · ${props.branch}` : ""} · {t("{n} files", { n: String(sections.length) })} <Text color={color.add}>+{total.added}</Text>{" "}
        <Text color={color.remove}>-{total.removed}</Text>
      </Text>
      <Box flexDirection="column" height={body} paddingLeft={1}>
        {sections.length === 0 ? <Text color={color.faint}>{t("No uncommitted changes.")}</Text> : null}
        {visible.map((s, i) => {
          const idx = first + i;
          const sel = idx === selected;
          return (
            <Text key={s.path} color={sel ? color.accent : undefined} backgroundColor={sel ? color.selection : undefined} bold={sel} wrap="truncate-end">
              {sel ? fileRowLine(s, inner - 1).padEnd(inner - 1) : fileRowLine(s, inner - 1)}
            </Text>
          );
        })}
      </Box>
      <Text color={color.edge}>{"─".repeat(Math.min(inner, 120))}</Text>
      <Text color={color.faint} wrap="truncate-end">
        {t("↑↓ select · ↵ open · a ask · esc/q close")}
      </Text>
    </Box>
  );
}

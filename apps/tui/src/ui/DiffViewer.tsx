/**
 * `/diff` review overlay: file list with +/- counts on the left brain,
 * per-file colored hunks one level down. Keyboard-first like ToolViewer:
 * ↑↓/jk move, Enter open, a ask (attach the file to the next prompt),
 * esc back/close. Lines are pre-wrapped so the overlay height is exact —
 * the same constraint as ToolViewer (Ink reprints the screen otherwise).
 */
import React from "react";
import { Box, useInput } from "ink";
import { Text } from "./safeText.js";
import { color, glyph } from "./theme.js";
import { isEscape } from "./keys.js";
import { truncateToWidth, wrapLine } from "./textWidth.js";
import { hunkLines, type DiffFileSection } from "./diffParse.js";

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
    if (section.isNew) out.push({ text: "  (new file — no hunk body in diff)", color: color.faint });
    else out.push({ text: "  (binary or empty diff)", color: color.faint });
    return out;
  }
  for (const line of hunks) {
    pushWrapped(out, line, width, diffLineStyle(line), "  ");
  }
  return out;
}

function fileRowLine(section: DiffFileSection, width: number): string {
  const counts = `+${section.added} -${section.removed}`;
  const tag = section.isNew ? " new" : section.isDeleted ? " del" : "";
  const path = section.oldPath && section.oldPath !== section.path ? `${section.oldPath} → ${section.path}` : section.path;
  return truncateToWidth(`${path}${tag}  ${counts}`, width);
}

export function DiffViewer(props: DiffViewerProps): React.ReactElement {
  const { sections, width, height, onClose, onAsk } = props;
  const initialIndex = Math.max(
    0,
    props.initialPath ? sections.findIndex((s) => s.path === props.initialPath) : 0,
  );
  const [selected, setSelected] = React.useState(initialIndex === -1 ? 0 : initialIndex);
  const [openPath, setOpenPath] = React.useState<string | null>(
    props.initialPath && sections.some((s) => s.path === props.initialPath) ? props.initialPath : null,
  );
  const [scroll, setScroll] = React.useState(0);
  const inner = Math.max(20, width - 2);
  const body = Math.max(3, height - 3);

  const open = openPath ? sections.find((s) => s.path === openPath) : undefined;
  const lines = open ? fileDiffLines(open, inner) : [];
  const maxScroll = Math.max(0, lines.length - body);

  useInput((ch, key) => {
    if (open) {
      const page = Math.max(1, body - 1);
      if (isEscape(ch, key) || key.leftArrow || ch === "q") {
        setOpenPath(null);
        setScroll(0);
      } else if (ch === "a") {
        onAsk(open.path, hunkLines(open).join("\n"));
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
    }
    else if (key.upArrow || ch === "k") setSelected((i) => Math.max(0, i - 1));
    else if (key.downArrow || ch === "j") setSelected((i) => Math.min(sections.length - 1, i + 1));
    else if (key.pageUp) setSelected((i) => Math.max(0, i - body));
    else if (key.pageDown) setSelected((i) => Math.min(sections.length - 1, i + body));
    else if (ch === "g") setSelected(0);
    else if (ch === "G") setSelected(sections.length - 1);
    else if ((key.return || key.rightArrow) && sections[selected]) {
      setOpenPath(sections[selected]!.path);
      setScroll(0);
    }
  });

  if (open) {
    const top = Math.min(scroll, maxScroll);
    const view = lines.slice(top, top + body);
    const pct = lines.length <= body ? "all" : `${Math.round(((top + view.length) / lines.length) * 100)}%`;
    return (
      <Box flexDirection="column" height={height}>
        <Text color={color.accent} bold wrap="truncate-end">
          {truncateToWidth(`${glyph.logo} Diff · ${open.path}  +${open.added} -${open.removed}`, inner)}
        </Text>
        <Box flexDirection="column" height={body} paddingLeft={1}>
          {view.map((l, i) => (
            <Text key={top + i} color={l.color} backgroundColor={l.bg} bold={l.bold} wrap="truncate-end">
              {l.bg ? l.text.padEnd(inner) : l.text || " "}
            </Text>
          ))}
        </Box>
        <Text color={color.edge}>{"─".repeat(Math.min(inner, 120))}</Text>
        <Text color={color.faint} wrap="truncate-end">
          ↑↓/jk scroll {glyph.dot} g/G top/bottom {glyph.dot} a ask {glyph.dot} esc back {glyph.dot} {pct}
        </Text>
      </Box>
    );
  }

  const totalAdded = sections.reduce((n, s) => n + s.added, 0);
  const totalRemoved = sections.reduce((n, s) => n + s.removed, 0);
  const first = Math.max(0, Math.min(selected - Math.floor(body / 2), Math.max(0, sections.length - body)));
  const visible = sections.slice(first, first + body);
  return (
    <Box flexDirection="column" height={height}>
      <Text color={color.accent} bold>
        {glyph.logo} Working tree changes{props.branch ? ` · ${props.branch}` : ""} · {sections.length} files{" "}
        <Text color={color.add}>+{totalAdded}</Text> <Text color={color.remove}>-{totalRemoved}</Text>
      </Text>
      <Box flexDirection="column" height={body} paddingLeft={1}>
        {sections.length === 0 ? <Text color={color.faint}>No uncommitted changes.</Text> : null}
        {visible.map((s, i) => {
          const idx = first + i;
          const sel = idx === selected;
          return (
            <Text
              key={s.path}
              color={sel ? color.accent : undefined}
              backgroundColor={sel ? color.selection : undefined}
              bold={sel}
              wrap="truncate-end"
            >
              {sel ? fileRowLine(s, inner - 1).padEnd(inner - 1) : fileRowLine(s, inner - 1)}
            </Text>
          );
        })}
      </Box>
      <Text color={color.edge}>{"─".repeat(Math.min(inner, 120))}</Text>
      <Text color={color.faint} wrap="truncate-end">
        ↑↓ select {glyph.dot} ↵ open {glyph.dot} a ask {glyph.dot} esc/q close
      </Text>
    </Box>
  );
}

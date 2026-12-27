// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
/**
 * Full-screen help panel: the key map, general conventions, and the command
 * catalog.
 *
 * Keyboard: Tab / ←→ / h l switch pages, ↑↓ j k PgUp PgDn g G scroll, Esc (or q)
 * closes. Mouse: click a tab to switch, click a command to insert it into the
 * prompt, wheel to scroll.
 *
 * The panel owns its height so the frame never resizes between pages — a
 * resizing overlay leaves stale rows behind on a partial repaint. The frame is
 * anchored at the top of the screen while the panel is open, so a mouse row maps
 * straight onto a layout row with no scroll bookkeeping.
 */

import { Box, useInput } from "ink";
import React from "react";
import { t } from "../i18n.js";
import { type CommandInfo, helpSections } from "./commands.js";
import { displayKeys, KEYMAP } from "./keymap.js";
import { isEscape } from "./keys.js";
import { onTermMouse, type TermMouseEvent } from "./mouse.js";
import { Text } from "./safeText.js";
import { textWidth, truncateToWidth, wrapLine } from "./textWidth.js";
import { color, glyph } from "./theme.js";

export type HelpPage = "help" | "general" | "commands";

export const HELP_PAGES: readonly HelpPage[] = ["help", "general", "commands"];

const PAGE_LABELS: Record<HelpPage, string> = {
  help: "Key map",
  general: "General",
  commands: "Commands",
};

/** Columns of the panel body. */
const PAD = 2;
/** Spaces between the two key-map columns. */
const COLUMN_GAP = 4;
/** Width reserved for a key chord before its description. */
const KEY_COLUMN = 13;
/** Spaces between a command label and its description. */
const COMMAND_GAP = 2;

const SHORTCUT_GROUPS = KEYMAP;

function generalSections(): readonly { title: string; lines: readonly string[] }[] {
  return [
    {
      title: t("What this is"),
      lines: [
        t("CodePilot runs a coding agent in your terminal. It reads and edits files and"),
        t("runs shell commands on your behalf; every session is stored as an append-only"),
        t("JSONL transcript you can resume later."),
      ],
    },
    {
      title: t("Modes"),
      lines: [
        t("chat    read-only questions and answers; no edits, no shell"),
        t("plan    read-only research that produces a plan"),
        t("agent   full autonomy (default)"),
      ],
    },
    {
      title: t("Permissions"),
      lines: [
        t("ask       prompt before every tool call"),
        t("auto-edit approve file edits, prompt for the rest"),
        t("yolo      never prompt (only in sandboxes you trust)"),
        t("auto      classifier approves benign calls, prompts for risky ones"),
        t("dont-ask  refuse anything that would need a prompt"),
      ],
    },
    {
      title: t("Configuration"),
      lines: [
        t("Presets bundle a permission mode with the sandbox policy: safe, standard,"),
        t("full-access, supervised-auto. Switch with /preset."),
        "",
        t("Settings live in ~/.codepilot/config.json. Project instructions are read from"),
        t("AGENTS.md (or CODEPILOT.md) in the working directory and its parents."),
        "",
        t("Custom commands are Markdown files under .codepilot/commands/ and run as"),
        t("/<name>; they are not listed on the Commands page."),
      ],
    },
  ];
}

/** One laid-out line of the body. Only `command` rows are click targets. */
type Row =
  | { kind: "blank" }
  | { kind: "heading"; text: string }
  | { kind: "text"; text: string }
  | { kind: "keys"; cells: readonly { keys: string; what: string }[] }
  | { kind: "command"; command: CommandInfo; labelWidth: number };

function shortcutRows(inner: number): Row[] {
  const columns = inner >= 76 ? 2 : 1;
  const _cellWidth = Math.floor((inner - COLUMN_GAP * (columns - 1)) / columns);
  const rows: Row[] = [];
  for (const group of SHORTCUT_GROUPS) {
    rows.push({ kind: "heading", text: group.title });
    for (let i = 0; i < group.items.length; i += columns) {
      const cells: { keys: string; what: string }[] = [];
      for (let c = 0; c < columns; c++) {
        const item = group.items[i + c];
        if (item) cells.push({ keys: displayKeys(item.id), what: item.what });
      }
      rows.push({ kind: "keys", cells });
    }
    rows.push({ kind: "blank" });
  }
  rows.pop();
  return rows;
}

function generalRows(inner: number): Row[] {
  const rows: Row[] = [];
  for (const section of generalSections()) {
    rows.push({ kind: "heading", text: section.title });
    for (const line of section.lines) {
      if (line === "") {
        rows.push({ kind: "blank" });
        continue;
      }
      for (const wrapped of wrapLine(line, inner)) rows.push({ kind: "text", text: wrapped });
    }
    rows.push({ kind: "blank" });
  }
  rows.pop();
  return rows;
}

function commandRows(inner: number): Row[] {
  const sections = helpSections();
  let labelWidth = 0;
  for (const section of sections) {
    for (const c of section.items) labelWidth = Math.max(labelWidth, commandLabel(c).length);
  }
  // One shared label column for every section, but always leave the description
  // a readable measure — a long argument hint truncates instead of squeezing it
  // out. RowLine must use this same width or the column stops lining up.
  const maxLabel = Math.max(18, inner - COMMAND_GAP - 24);
  labelWidth = Math.min(labelWidth, maxLabel);

  const rows: Row[] = [];
  for (const section of sections) {
    rows.push({ kind: "heading", text: section.title });
    for (const c of section.items) rows.push({ kind: "command", command: c, labelWidth });
    rows.push({ kind: "blank" });
  }
  rows.pop();
  return rows;
}

function commandLabel(c: CommandInfo): string {
  return c.args ? `/${c.name} ${c.args}` : `/${c.name}`;
}

function pageRows(page: HelpPage, inner: number): Row[] {
  if (page === "help") return shortcutRows(inner);
  if (page === "general") return generalRows(inner);
  return commandRows(inner);
}

/** The text clicking a command writes into the prompt. */
export function commandToInsert(c: CommandInfo): string {
  return c.args ? `/${c.name} ` : `/${c.name}`;
}

export function HelpPanel({
  width,
  height,
  version,
  model,
  onClose,
  onInsert,
}: {
  width: number;
  height: number;
  version: string;
  model: string | undefined;
  onClose(): void;
  onInsert(command: string): void;
}): React.ReactElement {
  const [page, setPage] = React.useState<HelpPage>("help");
  const [scroll, setScroll] = React.useState(0);

  const inner = Math.max(16, width - PAD * 2);
  const body = Math.max(4, height - 5);
  const rows = pageRows(page, inner);
  const maxScroll = Math.max(0, rows.length - body);

  const go = (delta: number): void => {
    const i = HELP_PAGES.indexOf(page);
    const next = HELP_PAGES[(i + delta + HELP_PAGES.length) % HELP_PAGES.length]!;
    setPage(next);
    setScroll(0);
  };

  const step = (delta: number): void => setScroll((s) => Math.min(maxScroll, Math.max(0, s + delta)));

  useInput((ch, key) => {
    if (isEscape(ch, key) || ch === "q") {
      onClose();
      return;
    }
    if (key.tab || key.rightArrow || key.leftArrow || ch === "h" || ch === "l") {
      go(key.leftArrow || ch === "h" ? -1 : 1);
      return;
    }
    if (key.upArrow || ch === "k") step(-1);
    else if (key.downArrow || ch === "j") step(1);
    else if (key.pageUp) step(-Math.max(1, body - 1));
    else if (key.pageDown) step(Math.max(1, body - 1));
    else if (ch === "g") setScroll(0);
    else if (ch === "G") setScroll(maxScroll);
  });

  // Tab hit boxes, in screen columns. Rendered on layout row 1.
  const pageLabel = (page: HelpPage): string => t(PAGE_LABELS[page]);
  const tabWidths = HELP_PAGES.map((p) => textWidth(pageLabel(p)) + 2);
  const tabBoxes: { page: HelpPage; x0: number; x1: number }[] = [];
  {
    let x = PAD;
    for (let i = 0; i < HELP_PAGES.length; i++) {
      const w = tabWidths[i]!;
      tabBoxes.push({ page: HELP_PAGES[i]!, x0: x, x1: x + w - 1 });
      x += w + 2;
    }
  }

  const top = Math.min(scroll, maxScroll);
  const view = rows.slice(top, top + body);

  // Read through a ref: the subscription is mounted once, the handler closes
  // over this render's geometry and page.
  const handlerRef = React.useRef<(e: TermMouseEvent) => void>(() => {});
  handlerRef.current = (e) => {
    if (e.action === "release") return;
    if (e.button === "wheelUp" || e.button === "wheelDown") {
      step(e.button === "wheelUp" ? -3 : 3);
      return;
    }
    if (e.button !== "left") return;
    if (e.y === 1) {
      const hit = tabBoxes.find((b) => e.x >= b.x0 && e.x <= b.x1);
      if (hit && hit.page !== page) {
        setPage(hit.page);
        setScroll(0);
      }
      return;
    }
    const offset = e.y - 3;
    if (offset < 0 || offset >= body) return;
    const row = view[offset];
    if (row?.kind === "command") onInsert(commandToInsert(row.command));
  };
  React.useEffect(() => onTermMouse((e) => handlerRef.current(e)), []);

  const hint =
    rows.length <= body
      ? `${glyph.dot} ${t("esc close")} ${glyph.dot} ${t("tab switch")}`
      : ` ${top + 1}-${top + view.length}/${rows.length} ${glyph.dot} ${t("esc close")} ${glyph.dot} ${t("tab switch")}`;

  return (
    <Box flexDirection="column" height={height} width="100%" overflow="hidden">
      <Box paddingX={PAD}>
        <Text color={color.accent} bold>
          {glyph.logo} {t("Help")}
        </Text>
        <Box flexGrow={1} />
        <Text color={color.faint} wrap="truncate-end">
          {truncateToWidth(`${model ?? t("no model")}${glyph.dot}v${version}`, Math.max(10, inner / 3))}
        </Text>
      </Box>

      <Box paddingX={PAD}>
        {tabBoxes.map((box, i) => (
          <Box key={box.page} marginRight={i === tabBoxes.length - 1 ? 0 : 2}>
            <Text inverse={box.page === page} bold={box.page === page} color={box.page === page ? undefined : color.faint}>
              {` ${pageLabel(box.page)} `}
            </Text>
          </Box>
        ))}
      </Box>

      <Box paddingX={PAD}>
        <Text color={color.edge}>{"─".repeat(inner)}</Text>
      </Box>

      <Box flexDirection="column" height={body} paddingX={PAD} flexShrink={0}>
        {view.map((row, i) => (
          <RowLine key={top + i} row={row} width={inner} />
        ))}
        {Array.from({ length: Math.max(0, body - view.length) }, (_, i) => (
          <Text key={`pad-${i}`}> </Text>
        ))}
      </Box>

      <Box paddingX={PAD}>
        <Text color={color.edge}>{"─".repeat(inner)}</Text>
      </Box>

      <Box paddingX={PAD}>
        <Text color={color.faint} wrap="truncate-end">
          {page === "commands" ? `${hint} ${glyph.dot} ${t("click to insert")}` : hint}
        </Text>
      </Box>
    </Box>
  );
}

function RowLine({ row, width }: { row: Row; width: number }): React.ReactElement {
  switch (row.kind) {
    case "blank":
      return <Text> </Text>;
    case "heading":
      return (
        <Text color={color.accent} bold wrap="truncate-end">
          {truncateToWidth(row.text, width)}
        </Text>
      );
    case "text":
      return (
        <Text color={color.faint} wrap="truncate-end">
          {truncateToWidth(row.text, width)}
        </Text>
      );
    case "keys": {
      const columns = row.cells.length;
      const cellWidth = Math.floor((width - COLUMN_GAP * (columns - 1)) / columns);
      const whatWidth = Math.max(6, cellWidth - KEY_COLUMN);
      return (
        <Box flexDirection="row">
          {row.cells.map((cell, i) => (
            <Box key={cell.keys} flexDirection="row" width={cellWidth}>
              <Text color={color.info}>{cell.keys.padEnd(KEY_COLUMN).slice(0, KEY_COLUMN)}</Text>
              <Text color={color.faint} wrap="truncate-end">
                {truncateToWidth(cell.what, whatWidth)}
              </Text>
              {i === row.cells.length - 1 ? null : <Text>{" ".repeat(COLUMN_GAP)}</Text>}
            </Box>
          ))}
        </Box>
      );
    }
    case "command": {
      const label = commandLabel(row.command);
      return (
        <Box flexDirection="row">
          <Box width={row.labelWidth} flexShrink={0}>
            <Text color={color.info} wrap="truncate-end">
              {truncateToWidth(label, row.labelWidth - COMMAND_GAP)}
            </Text>
          </Box>
          <Text color={color.faint} wrap="truncate-end">
            {truncateToWidth(row.command.description, width - row.labelWidth)}
          </Text>
        </Box>
      );
    }
  }
}

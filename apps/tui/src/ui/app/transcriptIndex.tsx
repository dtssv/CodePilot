/**
 * Incremental transcript index for the TUI viewport.
 *
 * The transcript can hold thousands of rows. Rebuilding every entry, closure
 * and height on each frame (input echo, scroll, streaming token) is wasted
 * work: rows are immutable so an unchanged prefix stays valid, and only the
 * visible window needs React elements. This module caches entry metadata and a
 * Fenwick height tree, updating only the changed suffix, and renders entries
 * solely for the viewport window.
 */

import { Box } from "ink";
import React from "react";
import { type InteractionState, isOpen } from "../interaction.js";
import { isRowSettled, type Row, rowKeyBase, type SubagentRun } from "../state.js";
import { defaultOpen, isCollapsibleRow, isVisibleRow, SubagentRunView, TranscriptItem } from "../TranscriptView.js";
import type { ViewportLayout } from "../TranscriptViewport.js";
import { glyph } from "../theme.js";
import type { TranscriptEntry } from "./entries.js";
import { rowHeight } from "./helpers.js";

const WELCOME_HEIGHT = 10;
const SUBAGENT_HEIGHT = 7;
const WELCOME_KEY = "welcome";

/** Prefix-sum tree over per-entry heights. Values are always >= 1, matching
 * the viewport's zero-height handling. */
class HeightTree {
  private values: number[] = [];
  private tree: number[] = [];
  private capacity = 0;

  get length(): number {
    return this.values.length;
  }

  at(index: number): number {
    return this.values[index] ?? 1;
  }

  total(): number {
    return this.query(this.values.length);
  }

  prefixBefore(count: number): number {
    return this.query(Math.min(count, this.values.length));
  }

  set(index: number, value: number): void {
    this.ensure(index + 1);
    while (this.values.length <= index) {
      this.values.push(0);
    }
    const old = this.values[index]!;
    if (old === value) return;
    this.values[index] = value;
    const delta = value - old;
    for (let i = index + 1; i <= this.capacity; i += i & -i) {
      this.tree[i]! += delta;
    }
  }

  push(value: number): void {
    this.set(this.values.length, value);
  }

  truncate(length: number): void {
    if (length >= this.values.length) return;
    for (let i = length; i < this.values.length; i++) {
      this.set(i, 0);
    }
    this.values.length = length;
  }

  reset(values: readonly number[]): void {
    this.values = [...values];
    this.rebuild(Math.max(64, this.nextPowerOfTwo(this.values.length)));
  }

  /** Find the entry containing `line` and how far into it the line sits. */
  findLine(line: number): { index: number; offset: number } {
    if (line < 0) return { index: 0, offset: 0 };
    const n = this.values.length;
    if (line >= this.total()) return { index: n, offset: 0 };
    let index = 0;
    let sum = 0;
    let bit = this.nextPowerOfTwo(Math.max(1, this.capacity)) >> 1;
    while (bit > 0) {
      const next = index + bit;
      if (next <= n && sum + this.tree[next]! <= line) {
        index = next;
        sum += this.tree[next]!;
      }
      bit >>= 1;
    }
    return { index, offset: line - sum };
  }

  private query(count: number): number {
    let sum = 0;
    for (let i = count; i > 0; i -= i & -i) sum += this.tree[i]!;
    return sum;
  }

  private ensure(n: number): void {
    if (n <= this.capacity) return;
    let capacity = this.capacity || 64;
    while (capacity < n) capacity *= 2;
    this.rebuild(capacity);
  }

  private rebuild(capacity: number): void {
    this.capacity = capacity;
    this.tree = new Array<number>(capacity + 1).fill(0);
    for (let idx = 1; idx <= capacity; idx++) {
      this.tree[idx]! += this.values[idx - 1] ?? 0;
      const parent = idx + (idx & -idx);
      if (parent <= capacity) this.tree[parent]! += this.tree[idx]!;
    }
  }

  private nextPowerOfTwo(n: number): number {
    let p = 1;
    while (p < n) p *= 2;
    return p;
  }
}

export interface TranscriptIndexMeta {
  key: string;
  estimate: number;
  interactive: boolean;
  open: boolean;
  drill?: { key: string; run: number };
  rowIndex: number;
  welcome?: boolean;
  row?: Row;
  run?: SubagentRun;
}

export interface TranscriptIndex {
  entries: TranscriptIndexMeta[];
  rows: readonly Row[];
  keys: string[];
  bases: string[];
  baseCounts: Map<string, number>;
  rowEntryStart: number[];
  keyToRow: Map<string, number>;
  keyToEntry: Map<string, number>;
  focusable: number[];
  liveKeys: Set<string>;
  tree: HeightTree;
  cols: number;
  interaction: InteractionState;
  prevExpanded: ReadonlySet<string>;
  prevCollapsed: ReadonlySet<string>;
  measured: ReadonlyMap<string, number>;
  lastMeasuredChanged: ReadonlySet<string> | null;
  busy: boolean;
  settled: number;
}

export interface SyncTranscriptIndexArgs {
  rows: readonly Row[];
  cols: number;
  interaction: InteractionState;
  measured: ReadonlyMap<string, number>;
  /** Keys whose measured height changed this frame; absent falls back to a
   * full map scan when the map identity changed. */
  measuredChanged?: ReadonlySet<string> | null;
  busy: boolean;
}

export function createTranscriptIndex(): TranscriptIndex {
  const welcome: TranscriptIndexMeta = {
    key: WELCOME_KEY,
    estimate: WELCOME_HEIGHT,
    interactive: false,
    open: true,
    rowIndex: -1,
    welcome: true,
  };
  return {
    entries: [welcome],
    rows: [],
    keys: [],
    bases: [],
    baseCounts: new Map(),
    rowEntryStart: [],
    keyToRow: new Map(),
    keyToEntry: new Map(),
    focusable: [],
    liveKeys: new Set([WELCOME_KEY]),
    tree: new HeightTree(),
    cols: 0,
    interaction: { expanded: new Set(), collapsed: new Set(), focus: -1, scroll: 0 },
    prevExpanded: new Set(),
    prevCollapsed: new Set(),
    measured: new Map(),
    lastMeasuredChanged: null,
    busy: false,
    settled: 0,
  };
}

function effectiveHeight(meta: TranscriptIndexMeta, measured: ReadonlyMap<string, number>): number {
  return Math.max(1, measured.get(meta.key) ?? meta.estimate);
}

function changedSetKeys(prev: ReadonlySet<string>, next: ReadonlySet<string>): string[] {
  if (prev === next) return [];
  const out: string[] = [];
  for (const key of next) {
    if (!prev.has(key)) out.push(key);
  }
  for (const key of prev) {
    if (!next.has(key)) out.push(key);
  }
  return out;
}

function removeSuffix(index: TranscriptIndex, startEntry: number, startRow: number): void {
  const oldEntries = index.entries;
  for (let e = startEntry; e < oldEntries.length; e++) {
    const meta = oldEntries[e]!;
    index.keyToEntry.delete(meta.key);
    index.liveKeys.delete(meta.key);
  }
  const oldKeys = index.keys;
  for (let i = startRow; i < oldKeys.length; i++) {
    index.keyToRow.delete(oldKeys[i]!);
    const base = index.bases[i]!;
    const count = index.baseCounts.get(base) ?? 0;
    if (count <= 1) index.baseCounts.delete(base);
    else index.baseCounts.set(base, count - 1);
  }
  index.entries.length = startEntry;
  index.tree.truncate(startEntry);
  while (index.focusable.length > 0 && index.focusable[index.focusable.length - 1]! >= startEntry) {
    index.focusable.pop();
  }
  index.keys.length = startRow;
  index.bases.length = startRow;
  index.rowEntryStart.length = startRow;
}

function generateKeys(index: TranscriptIndex, rows: readonly Row[], startRow: number): void {
  for (let i = startRow; i < rows.length; i++) {
    const row = rows[i]!;
    const base = rowKeyBase(row);
    const n = index.baseCounts.get(base) ?? 0;
    index.baseCounts.set(base, n + 1);
    index.bases.push(base);
    index.keys.push(n === 0 ? base : `${base}#${n}`);
  }
}

function pushEntry(index: TranscriptIndex, meta: TranscriptIndexMeta, measured: ReadonlyMap<string, number>): void {
  const entryIndex = index.entries.length;
  index.entries.push(meta);
  index.keyToEntry.set(meta.key, entryIndex);
  index.liveKeys.add(meta.key);
  if (meta.interactive || meta.drill) index.focusable.push(entryIndex);
  index.tree.push(effectiveHeight(meta, measured));
}

function buildRowEntries(
  index: TranscriptIndex,
  rows: readonly Row[],
  startRow: number,
  cols: number,
  interaction: InteractionState,
  measured: ReadonlyMap<string, number>,
): void {
  for (let i = startRow; i < rows.length; i++) {
    const row = rows[i]!;
    const key = index.keys[i]!;
    index.keyToRow.set(key, i);
    index.rowEntryStart.push(index.entries.length);
    if (!isVisibleRow(row)) continue;
    const open = isOpen(interaction, key, defaultOpen(row));
    const focused = interaction.focus === index.entries.length;
    pushEntry(
      index,
      {
        key,
        estimate: rowHeight(row, cols, { open, focused }),
        interactive: isCollapsibleRow(row),
        open,
        rowIndex: i,
        row,
      },
      measured,
    );
    const runs = row.kind === "tool" ? (row.tool.subagents ?? []) : [];
    for (const run of runs) {
      pushEntry(
        index,
        {
          key: `${key}#sa${run.index}`,
          estimate: SUBAGENT_HEIGHT,
          interactive: true,
          open: false,
          drill: { key, run: run.index },
          rowIndex: i,
          run,
        },
        measured,
      );
    }
  }
}

function updateSettled(
  index: TranscriptIndex,
  rows: readonly Row[],
  oldRows: readonly Row[],
  oldBusy: boolean,
  oldSettled: number,
  firstChangedRow: number | undefined,
  busy: boolean,
): void {
  if (!busy) {
    index.settled = rows.length;
    return;
  }
  if (oldBusy && firstChangedRow === undefined) {
    index.settled = Math.min(oldSettled, rows.length);
    return;
  }
  let start = 0;
  if (oldBusy) {
    start = Math.min(oldSettled, rows.length);
    if (firstChangedRow !== undefined && firstChangedRow <= oldSettled) start = Math.min(firstChangedRow, rows.length);
  }
  let settled = start;
  while (settled < rows.length && isRowSettled(rows[settled]!, settled, rows.length)) settled++;
  index.settled = settled;
  void oldRows;
}

function updateInteraction(
  index: TranscriptIndex,
  _rows: readonly Row[],
  cols: number,
  interaction: InteractionState,
  measured: ReadonlyMap<string, number>,
): void {
  const changedKeys = [...changedSetKeys(index.prevExpanded, interaction.expanded), ...changedSetKeys(index.prevCollapsed, interaction.collapsed)];
  for (const key of changedKeys) {
    const rowIndex = index.keyToRow.get(key);
    if (rowIndex === undefined) continue;
    const entryIndex = index.keyToEntry.get(key);
    if (entryIndex === undefined) continue;
    const meta = index.entries[entryIndex];
    if (!meta?.row) continue;
    const open = isOpen(interaction, key, defaultOpen(meta.row));
    if (open === meta.open) continue;
    meta.open = open;
    meta.estimate = rowHeight(meta.row, cols, { open, focused: interaction.focus === entryIndex });
    index.tree.set(entryIndex, effectiveHeight(meta, measured));
  }
  if (interaction.focus !== index.interaction.focus) {
    for (const entryIndex of [index.interaction.focus, interaction.focus]) {
      const meta = index.entries[entryIndex];
      if (!meta?.row) continue;
      meta.estimate = rowHeight(meta.row, cols, { open: meta.open, focused: entryIndex === interaction.focus });
      index.tree.set(entryIndex, effectiveHeight(meta, measured));
    }
  }
  index.prevExpanded = interaction.expanded;
  index.prevCollapsed = interaction.collapsed;
}

function updateMeasured(index: TranscriptIndex, measured: ReadonlyMap<string, number>, changed: ReadonlySet<string> | null | undefined): void {
  if (changed) {
    for (const key of changed) {
      const entryIndex = index.keyToEntry.get(key);
      if (entryIndex === undefined) continue;
      const meta = index.entries[entryIndex]!;
      index.tree.set(entryIndex, effectiveHeight(meta, measured));
    }
    return;
  }
  for (const [key] of measured) {
    const entryIndex = index.keyToEntry.get(key);
    if (entryIndex === undefined) continue;
    const meta = index.entries[entryIndex]!;
    index.tree.set(entryIndex, effectiveHeight(meta, measured));
  }
}

/** Bring the cached index in line with the current rows/width/interaction. */
export function syncTranscriptIndex(index: TranscriptIndex, args: SyncTranscriptIndexArgs): TranscriptIndex {
  const { rows, cols, interaction, measured, busy } = args;
  const oldRows = index.rows;
  const oldInteraction = index.interaction;
  const oldBusy = index.busy;
  const oldSettled = index.settled;
  const oldMeasured = index.measured;
  const rowsChanged = rows !== oldRows;
  const colsChanged = cols !== index.cols;
  const measuredChanged = measured !== oldMeasured;
  let firstChangedRow: number | undefined;

  if (rowsChanged || colsChanged) {
    if (rowsChanged && colsChanged) {
      // Width changes every height estimate; rebuild rows and entries wholesale.
      const oldKeys = index.keys;
      const oldBases = index.bases;
      void oldKeys;
      void oldBases;
      index.baseCounts.clear();
      index.keys = [];
      index.bases = [];
      index.rowEntryStart = [];
      index.keyToRow.clear();
      index.keyToEntry.clear();
      index.liveKeys = new Set([WELCOME_KEY]);
      index.focusable = [];
      index.entries = [index.entries[0]!];
      index.tree.reset([effectiveHeight(index.entries[0]!, measured)]);
      generateKeys(index, rows, 0);
      buildRowEntries(index, rows, 0, cols, interaction, measured);
      firstChangedRow = 0;
    } else if (colsChanged) {
      // Same rows, new width: keep keys, rebuild entry metadata/heights.
      index.entries = [index.entries[0]!];
      index.tree.reset([effectiveHeight(index.entries[0]!, measured)]);
      index.keyToEntry.clear();
      index.keyToRow.clear();
      index.liveKeys = new Set([WELCOME_KEY]);
      index.focusable = [];
      index.rowEntryStart = [];
      buildRowEntries(index, rows, 0, cols, interaction, measured);
      firstChangedRow = 0;
    } else {
      let first = 0;
      const common = Math.min(rows.length, oldRows.length);
      while (first < common && rows[first] === oldRows[first]) first++;
      if (rows.length === oldRows.length && first === rows.length) first = rows.length;
      firstChangedRow = first;
      const rowsBefore = oldRows.length;
      const startEntry = first < rowsBefore ? index.rowEntryStart[first]! : index.entries.length;
      removeSuffix(index, startEntry, first);
      generateKeys(index, rows, first);
      buildRowEntries(index, rows, first, cols, interaction, measured);
    }
    index.rows = rows;
    index.cols = cols;
  }

  updateInteraction(index, rows, cols, interaction, measured);
  const changedSet = args.measuredChanged ?? null;
  if (measuredChanged && changedSet !== null && changedSet !== index.lastMeasuredChanged) {
    updateMeasured(index, measured, changedSet);
  } else if (measuredChanged && changedSet === null) {
    updateMeasured(index, measured, null);
  }
  index.lastMeasuredChanged = changedSet;
  updateSettled(index, rows, oldRows, oldBusy, oldSettled, rowsChanged ? firstChangedRow : undefined, busy);
  index.interaction = interaction;
  index.measured = measured;
  index.busy = busy;
  void oldInteraction;
  return index;
}

export interface VisibleTranscriptArgs {
  rows: readonly Row[];
  welcome: React.ReactElement;
  interaction: InteractionState;
  liveFrom: number;
  liveMaxLines: number;
}

/** Construct React entries only for the viewport's visible index range. */
export function visibleTranscriptEntries(index: TranscriptIndex, layout: ViewportLayout, args: VisibleTranscriptArgs): TranscriptEntry[] {
  const { rows, welcome, interaction, liveFrom, liveMaxLines } = args;
  const out: TranscriptEntry[] = [];
  const start = Math.max(0, layout.start);
  const end = Math.min(index.entries.length, layout.end);
  for (let i = start; i < end; i++) {
    const meta = index.entries[i]!;
    const height = index.tree.at(i);
    if (meta.welcome) {
      out.push({
        key: meta.key,
        height,
        interactive: false,
        open: true,
        render: () => <Box paddingX={1}>{welcome}</Box>,
      });
      continue;
    }
    if (meta.run) {
      const run = meta.run;
      const row = rows[meta.rowIndex];
      const multi = row && row.kind === "tool" ? (row.tool.subagents?.length ?? 0) > 1 : false;
      const focused = interaction.focus === i;
      out.push({
        key: meta.key,
        height,
        interactive: true,
        open: false,
        drill: meta.drill,
        render: () => (
          <Box paddingLeft={3} paddingRight={1}>
            <SubagentRunView run={run} multi={multi} live={run.state === "running"} open={focused} focused={focused} drillable />
          </Box>
        ),
      });
      continue;
    }
    const row = meta.row ?? rows[meta.rowIndex];
    if (!row) continue;
    const live = meta.rowIndex >= liveFrom;
    const open = meta.open;
    const focused = interaction.focus === i;
    const nested = row.kind === "tool" && (row.tool.subagents?.length ?? 0) > 0;
    out.push({
      key: meta.key,
      height,
      interactive: meta.interactive,
      open,
      render: () => (
        <Box paddingX={1} flexDirection="column">
          <TranscriptItem row={row} live={live} view={{ open, focused, runsNested: nested }} maxLines={liveMaxLines} />
        </Box>
      ),
    });
  }
  return out;
}

function layoutHeader(above: number): string | undefined {
  return above > 0 ? `${glyph.arrow} ${above} ${above === 1 ? "line" : "lines"} above ${glyph.dot} PgDn to follow` : undefined;
}

function layoutFooter(below: number): string | undefined {
  return below > 0 ? `PgDn ${glyph.arrow} ${below} ${below === 1 ? "line" : "lines"} below` : undefined;
}

/** Pure viewport layout over the cached height tree (same semantics as the
 * array-based viewportLayout). */
export function transcriptIndexLayout(index: TranscriptIndex, height: number, scroll: number): ViewportLayout {
  const total = index.tree.total();
  const maxScroll = Math.max(0, total - Math.max(1, height));
  const clamped = Math.max(0, Math.min(maxScroll, Math.round(scroll)));
  const endLine = Math.max(0, total - clamped);
  const startLine = Math.max(0, endLine - Math.max(1, height));
  const window = {
    startLine,
    endLine,
    above: startLine,
    below: total - endLine,
    maxScroll,
    totalLines: total,
  };
  const header = layoutHeader(window.above);
  const footer = layoutFooter(window.below);
  const bodyTop = header ? 1 : 0;
  const bodyHeight = Math.max(1, height - bodyTop - (footer ? 1 : 0));
  let start = index.entries.length;
  let end = index.entries.length;
  let offset = 0;
  if (startLine < endLine && total > 0) {
    const first = index.tree.findLine(startLine);
    if (first.index < index.entries.length) {
      start = first.index;
      offset = Math.max(0, Math.min(index.tree.at(start) - 1, first.offset));
      const last = index.tree.findLine(endLine - 1);
      end = Math.min(index.entries.length, last.index + 1);
    }
  }
  return { window, start, end, offset, bodyTop, bodyHeight, header, footer };
}

export function transcriptIndexEntryAtScreenY(index: TranscriptIndex, layout: ViewportLayout, screenY: number): number {
  const local = screenY - layout.bodyTop;
  if (local < 0 || local >= layout.bodyHeight) return -1;
  const target = layout.window.startLine + local;
  if (target < 0 || target >= index.tree.total()) return -1;
  const found = index.tree.findLine(target);
  if (found.index >= layout.start && found.index < layout.end) return found.index;
  return -1;
}

export function transcriptIndexEntryTop(index: TranscriptIndex, entryIndex: number): number {
  if (entryIndex <= 0) return 0;
  return index.tree.prefixBefore(Math.min(entryIndex, index.entries.length));
}

export function transcriptIndexScrollToShow(index: TranscriptIndex, height: number, scroll: number, entryIndex: number): number {
  if (entryIndex < 0 || entryIndex >= index.entries.length) return scroll;
  const total = index.tree.total();
  const maxScroll = Math.max(0, total - Math.max(1, height));
  const clamped = Math.max(0, Math.min(maxScroll, Math.round(scroll)));
  const endLine = Math.max(0, total - clamped);
  const startLine = Math.max(0, endLine - Math.max(1, height));
  const start = index.tree.prefixBefore(entryIndex);
  const h = index.tree.at(entryIndex);
  const clamp = (value: number): number => Math.max(0, Math.min(maxScroll, value));
  if (start < startLine) return clamp(total - start - height);
  if (start + h > endLine) return clamp(total - start - Math.min(h, height));
  return scroll;
}

export function nextFocusableIndexed(index: TranscriptIndex, from: number, delta: number): number {
  const candidates = index.focusable;
  if (candidates.length === 0) return -1;
  let lo = 0;
  let hi = candidates.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (candidates[mid]! < from) lo = mid + 1;
    else hi = mid;
  }
  if (candidates[lo] !== from) return delta > 0 ? candidates[0]! : candidates[candidates.length - 1]!;
  return candidates[(lo + delta + candidates.length) % candidates.length]!;
}

export function lastFocusableIndexed(index: TranscriptIndex): number {
  const candidates = index.focusable;
  return candidates.length === 0 ? -1 : candidates[candidates.length - 1]!;
}

export function indexedEntryMeta(index: TranscriptIndex, entryIndex: number): TranscriptIndexMeta | undefined {
  return index.entries[entryIndex];
}

export function indexedRunsForKey(index: TranscriptIndex, key: string): readonly SubagentRun[] {
  const rowIndex = index.keyToRow.get(key);
  if (rowIndex === undefined) return [];
  const row = index.rows[rowIndex];
  return row && row.kind === "tool" ? (row.tool.subagents ?? []) : [];
}

export function indexedEntryIndexForKey(index: TranscriptIndex, key: string): number | undefined {
  return index.keyToEntry.get(key);
}

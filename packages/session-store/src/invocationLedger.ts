// Canonical per-session tool invocation ledger. Derived from the append-only
// JSONL event stream on demand; the JSONL remains authoritative and this view
// is always rebuildable.

import type { ToolErrorInfo, ToolInvocationInfo } from "@codepilot/contracts/blocks.js";
import type { Event } from "@codepilot/contracts/events.js";

export type ToolInvocationOutcome = "ok" | "error" | "rejected" | "interrupted" | "unknown_outcome" | "incomplete";

export interface ToolInvocationLedgerEntry {
  /** Invocation id carried by tool_invocation; for legacy rows this is the tool call id. */
  invocationId: string;
  /** Parent tool call for nested code_mode / tools.call invocations. */
  parentToolCallId?: string | undefined;
  name: string;
  invocation?: ToolInvocationInfo | undefined;
  /** Sub-agent session when this invocation was relayed inside a subagent progress event. */
  subagentSessionId?: string | undefined;
  /** Session containing the task invocation that spawned this sub-agent (undefined = main session). */
  subagentParentSessionId?: string | undefined;
  /** Task invocation in the parent session that spawned this sub-agent. */
  subagentParentToolCallId?: string | undefined;
  startedAt?: number | undefined;
  finishedAt?: number | undefined;
  durationMs?: number | undefined;
  outcome: ToolInvocationOutcome;
  error?: ToolErrorInfo | undefined;
  /** Durable permission adjudication correlated to this invocation, when one was recorded. */
  permission?: Omit<Extract<Event, { type: "permission_decision" }>, "type"> | undefined;
  /** Whether the row came from canonical lifecycle events or legacy call/start/result rows. */
  recordKind: "canonical" | "legacy";
}

interface MutableEntry extends Omit<ToolInvocationLedgerEntry, "outcome" | "recordKind"> {
  firstIndex: number;
  canonical: boolean;
  sawStarted: boolean;
  sawFinished: boolean;
  finishedWithoutStarted: boolean;
  legacyStarted: boolean;
  legacyResult?:
    | {
        isError: boolean;
        error?: ToolErrorInfo | undefined;
        ts?: number | undefined;
      }
    | undefined;
  canonicalOk?: boolean | undefined;
}

function entryKey(e: { invocationId: string; parentToolCallId?: string | undefined; subagentSessionId?: string | undefined }): string {
  return `${e.subagentSessionId ?? "main"}:${e.parentToolCallId ?? "root"}:${e.invocationId}`;
}

export interface FlattenedToolInvocationEvent {
  event: Event;
  /** Depth-first index across the original event stream and relayed nested events. */
  index: number;
  /** Zero for rows persisted directly in this session; increases inside subagent relay wrappers. */
  relayDepth: number;
  subagentSessionId?: string | undefined;
  subagentParentSessionId?: string | undefined;
  subagentParentToolCallId?: string | undefined;
}

function flattenEvents(events: readonly Event[], subagentSessionId?: string): FlattenedToolInvocationEvent[] {
  interface CausalContext {
    subagentSessionId?: string | undefined;
    parentSessionId?: string | undefined;
    parentToolCallId?: string | undefined;
    relayDepth: number;
  }
  const out: FlattenedToolInvocationEvent[] = [];
  let index = 0;
  const visit = (event: Event, inherited: CausalContext): void => {
    // A relay wrapper starts a new causal scope: events inside it belong to
    // that sub-agent, while its `parentToolCallId` points at the task invocation
    // in the immediately enclosing session (undefined session = main). Nested
    // relays therefore form a chain rather than being incorrectly attributed
    // directly to main.
    const current: CausalContext =
      event.type === "subagent" && event.sessionId !== undefined
        ? {
            subagentSessionId: event.sessionId,
            ...(inherited.subagentSessionId ? { parentSessionId: inherited.subagentSessionId } : {}),
            ...((event.parentToolCallId ?? inherited.parentToolCallId)
              ? {
                  parentToolCallId: event.parentToolCallId ?? inherited.parentToolCallId,
                }
              : {}),
            relayDepth: inherited.relayDepth + 1,
          }
        : inherited;
    // Recovery may persist a relayed invocation's terminal row at top level
    // with explicit sub-agent correlation metadata. Prefer that explicit scope
    // for the row itself, but do not let it mutate the inherited relay context.
    const explicitScope = event.type === "tool_invocation" ? event : undefined;
    const effectiveSubagentSessionId = explicitScope?.subagentSessionId ?? current.subagentSessionId;
    const effectiveParentSessionId = explicitScope?.subagentParentSessionId ?? current.parentSessionId;
    const effectiveParentToolCallId = explicitScope?.subagentParentToolCallId ?? current.parentToolCallId;
    out.push({
      event,
      index: index++,
      relayDepth: current.relayDepth,
      ...(effectiveSubagentSessionId ? { subagentSessionId: effectiveSubagentSessionId } : {}),
      ...(effectiveParentSessionId ? { subagentParentSessionId: effectiveParentSessionId } : {}),
      ...(effectiveParentToolCallId ? { subagentParentToolCallId: effectiveParentToolCallId } : {}),
    });
    if (event.type === "subagent" && event.event) {
      visit(event.event, current);
    }
  };
  for (const event of events) {
    visit(event, {
      ...(subagentSessionId ? { subagentSessionId } : {}),
      relayDepth: 0,
    });
  }
  return out;
}

/** Flatten top-level and subagent-relayed events with input-free causal scope.
 * Shared by the ledger, crash recovery and interrupted-run checkpoints so all
 * three interpret the append-only JSONL the same way. */
export function flattenToolInvocationEvents(events: readonly Event[]): FlattenedToolInvocationEvent[] {
  return flattenEvents(events);
}

function getOrCreate(
  entries: Map<string, MutableEntry>,
  key: string,
  init: Omit<MutableEntry, "firstIndex" | "canonical" | "sawStarted" | "sawFinished" | "finishedWithoutStarted" | "legacyStarted">,
  index: number,
): MutableEntry {
  const existing = entries.get(key);
  if (existing) {
    existing.firstIndex = Math.min(existing.firstIndex, index);
    return existing;
  }
  const created: MutableEntry = {
    ...init,
    firstIndex: index,
    canonical: false,
    sawStarted: false,
    sawFinished: false,
    finishedWithoutStarted: false,
    legacyStarted: false,
  };
  entries.set(key, created);
  return created;
}

/** Build a canonical invocation view from session events, including events
 * relayed from sub-agents. Modern tool_invocation rows are preferred; legacy
 * tool_call/tool_started/tool_result rows are folded in so older sessions and
 * crash-sealed calls remain inspectable. */
export function buildToolInvocationLedger(events: readonly Event[]): ToolInvocationLedgerEntry[] {
  const flat = flattenEvents(events);
  const entries = new Map<string, MutableEntry>();

  for (const { event: e, index, subagentSessionId, subagentParentSessionId, subagentParentToolCallId } of flat) {
    if (e.type === "permission_decision") {
      const key = entryKey({
        invocationId: e.invocationId,
        parentToolCallId: e.parentToolCallId,
        subagentSessionId,
      });
      const row = getOrCreate(
        entries,
        key,
        {
          invocationId: e.invocationId,
          ...(e.parentToolCallId ? { parentToolCallId: e.parentToolCallId } : {}),
          name: e.tool,
          ...(subagentSessionId ? { subagentSessionId } : {}),
          ...(subagentParentSessionId ? { subagentParentSessionId } : {}),
          ...(subagentParentToolCallId ? { subagentParentToolCallId } : {}),
        },
        index,
      );
      const { type: _type, ...permission } = e;
      row.permission = permission;
      continue;
    }

    if (e.type === "tool_invocation") {
      const key = entryKey({
        invocationId: e.invocationId,
        parentToolCallId: e.parentToolCallId,
        subagentSessionId,
      });
      const row = getOrCreate(
        entries,
        key,
        {
          invocationId: e.invocationId,
          ...(e.parentToolCallId ? { parentToolCallId: e.parentToolCallId } : {}),
          name: e.name,
          ...(e.invocation ? { invocation: e.invocation } : {}),
          ...(subagentSessionId ? { subagentSessionId } : {}),
          ...(subagentParentSessionId ? { subagentParentSessionId } : {}),
          ...(subagentParentToolCallId ? { subagentParentToolCallId } : {}),
        },
        index,
      );
      if (subagentSessionId && !row.subagentSessionId) row.subagentSessionId = subagentSessionId;
      if (subagentParentSessionId && !row.subagentParentSessionId) row.subagentParentSessionId = subagentParentSessionId;
      if (subagentParentToolCallId && !row.subagentParentToolCallId) row.subagentParentToolCallId = subagentParentToolCallId;
      row.canonical = true;
      row.name = e.name;
      if (e.invocation) row.invocation = e.invocation;
      if (e.phase === "started") {
        row.sawStarted = true;
        row.startedAt ??= e.ts;
      } else {
        row.sawFinished = true;
        row.finishedWithoutStarted ||= !row.sawStarted;
        row.finishedAt ??= e.ts;
        row.durationMs ??= e.durationMs;
        if (e.error) row.error = e.error;
        if (e.ok !== undefined) row.canonicalOk = e.ok;
      }
      continue;
    }

    if (e.type !== "tool_call" && e.type !== "tool_started" && e.type !== "tool_result") continue;
    const invocationId = e.type === "tool_call" ? e.id : e.toolCallId;
    const key = entryKey({ invocationId, subagentSessionId });
    const row = getOrCreate(
      entries,
      key,
      {
        invocationId,
        name: e.name,
        ...(e.invocation ? { invocation: e.invocation } : {}),
        ...(subagentSessionId ? { subagentSessionId } : {}),
        ...(subagentParentSessionId ? { subagentParentSessionId } : {}),
        ...(subagentParentToolCallId ? { subagentParentToolCallId } : {}),
      },
      index,
    );
    if (e.invocation && !row.invocation) row.invocation = e.invocation;
    if (e.type === "tool_call") {
      row.name = e.name;
    } else if (e.type === "tool_started") {
      row.legacyStarted = true;
      row.startedAt ??= e.ts;
    } else {
      row.legacyResult = {
        isError: e.isError === true,
        error: e.error,
        ts: e.ts,
      };
      row.finishedAt ??= e.ts;
      if (e.error) row.error = e.error;
    }
  }

  return [...entries.values()]
    .sort((a, b) => a.firstIndex - b.firstIndex)
    .map((row) => {
      let outcome: ToolInvocationOutcome;
      const unknownOutcome = row.error?.code === "outcome_unknown";
      const interruptedTerminal = row.error?.code === "interrupted";
      if (row.canonical && row.sawFinished) {
        outcome = row.finishedWithoutStarted
          ? "rejected"
          : unknownOutcome
            ? "unknown_outcome"
            : interruptedTerminal
              ? "interrupted"
              : row.canonicalOk === false || row.error
                ? "error"
                : "ok";
      } else if (row.legacyResult) {
        outcome = unknownOutcome ? "unknown_outcome" : interruptedTerminal ? "interrupted" : row.legacyResult.isError ? "error" : "ok";
      } else if (row.sawStarted || row.legacyStarted) {
        outcome = "interrupted";
      } else {
        outcome = "incomplete";
      }
      const {
        firstIndex: _firstIndex,
        canonical,
        sawStarted: _sawStarted,
        sawFinished: _sawFinished,
        finishedWithoutStarted: _finishedWithoutStarted,
        legacyStarted: _legacyStarted,
        legacyResult: _legacyResult,
        canonicalOk: _canonicalOk,
        ...publicRow
      } = row;
      return {
        ...publicRow,
        outcome,
        recordKind: canonical ? ("canonical" as const) : ("legacy" as const),
      };
    });
}

export interface ToolInvocationLedgerQuery {
  outcome?: ToolInvocationOutcome | undefined;
  /** Case-insensitive text matched against non-sensitive metadata only. */
  text?: string | undefined;
  /** Maximum rows shown. `--all` clears the default cap. */
  limit?: number | undefined;
}

/** Parse `/invocations` arguments shared by thin clients. Syntax:
 * `[--ok|--error|--rejected|--interrupted|--unknown-outcome|--incomplete] [--all|--limit N] [text…]`.
 * Free text never matches tool input; only names, ids, parents, provenance and
 * subagent/session correlation metadata are searched. */
export function parseToolInvocationLedgerQuery(args: string): ToolInvocationLedgerQuery {
  const out: ToolInvocationLedgerQuery = {};
  const text: string[] = [];
  const parts = args.split(/\s+/).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i]!;
    const part = raw.toLowerCase();
    if (part === "--all") {
      out.limit = Number.MAX_SAFE_INTEGER;
    } else if (part === "--limit") {
      const n = Number(parts[++i]);
      if (Number.isInteger(n) && n > 0) out.limit = n;
    } else if (part.startsWith("--limit=")) {
      const n = Number(part.slice("--limit=".length));
      if (Number.isInteger(n) && n > 0) out.limit = n;
    } else if (part === "--ok" || part === "--error" || part === "--rejected" || part === "--interrupted" || part === "--incomplete") {
      out.outcome = part.slice(2) as ToolInvocationOutcome;
    } else if (part === "--unknown-outcome" || part === "--unknown_outcome") {
      out.outcome = "unknown_outcome";
    } else if (!part.startsWith("--")) {
      text.push(raw);
    }
  }
  if (text.length > 0) out.text = text.join(" ").toLowerCase();
  return out;
}

function matchesToolInvocationLedgerQuery(row: ToolInvocationLedgerEntry, query: ToolInvocationLedgerQuery): boolean {
  if (query.outcome && row.outcome !== query.outcome) return false;
  if (!query.text) return true;
  const haystack = [
    row.invocationId,
    row.parentToolCallId,
    row.subagentParentSessionId,
    row.subagentParentToolCallId,
    row.name,
    row.outcome,
    row.recordKind,
    row.invocation?.source,
    row.invocation?.mcpServer,
    row.invocation?.mcpToolName,
    row.invocation?.pluginName,
    row.subagentSessionId,
    row.error?.code,
  ]
    .filter((v): v is string => typeof v === "string")
    .join("\n")
    .toLowerCase();
  return haystack.includes(query.text);
}

/** Apply a parsed diagnostics query before rendering. */
export function filterToolInvocationLedger(entries: readonly ToolInvocationLedgerEntry[], query: ToolInvocationLedgerQuery): ToolInvocationLedgerEntry[] {
  const matched = entries.filter((row) => matchesToolInvocationLedgerQuery(row, query));
  return query.limit === undefined ? matched : matched.slice(-query.limit);
}

export type ToolInvocationCausalRelation = "root" | "nested" | "subagent" | "orphan";

export interface ToolInvocationCausalRow {
  entry: ToolInvocationLedgerEntry;
  /** Zero for root/orphan rows; increases along the displayed causal tree. */
  depth: number;
  /** Edge by which this row is attached to its displayed parent. */
  relation: ToolInvocationCausalRelation;
  /** Direct children present in the rows supplied to the projector. */
  childCount: number;
  /** False for ancestors retained only as filter context. */
  matched: boolean;
}

function invocationNodeKey(sessionId: string | undefined, invocationId: string): string {
  return `${sessionId ?? "main"}:${invocationId}`;
}

function invocationParentReference(row: ToolInvocationLedgerEntry):
  | {
      invocationId: string;
      sessionId?: string | undefined;
      relation: "nested" | "subagent";
    }
  | undefined {
  if (row.parentToolCallId) {
    return {
      invocationId: row.parentToolCallId,
      ...(row.subagentSessionId ? { sessionId: row.subagentSessionId } : {}),
      relation: "nested",
    };
  }
  if (row.subagentParentToolCallId) {
    return {
      invocationId: row.subagentParentToolCallId,
      ...(row.subagentParentSessionId ? { sessionId: row.subagentParentSessionId } : {}),
      relation: "subagent",
    };
  }
  return undefined;
}

/** Project flat ledger entries into a deterministic causal tree. Nested
 * code_mode edges win over subagent-spawn edges; missing parents become
 * explicit orphans rather than being silently treated as roots. The input order
 * remains the sibling order, so no timing or lifecycle data is invented. */
export function buildToolInvocationCausalRows(
  entries: readonly ToolInvocationLedgerEntry[],
  matchedEntries?: ReadonlySet<ToolInvocationLedgerEntry>,
): ToolInvocationCausalRow[] {
  const lookup = new Map<string, number>();
  entries.forEach((row, index) => {
    const key = invocationNodeKey(row.subagentSessionId, row.invocationId);
    if (!lookup.has(key)) lookup.set(key, index);
  });

  const links = new Map<number, { parent: number; relation: "nested" | "subagent" }>();
  const orphaned = new Set<number>();
  entries.forEach((row, index) => {
    const ref = invocationParentReference(row);
    if (!ref) return;
    const parent = lookup.get(invocationNodeKey(ref.sessionId, ref.invocationId));
    if (parent === undefined || parent === index) {
      orphaned.add(index);
      return;
    }
    links.set(index, { parent, relation: ref.relation });
  });

  // Corrupt/legacy event streams can theoretically contain cycles. Each node
  // has at most one parent, so the graph is functional and cycles can be broken
  // in linear time with visiting/done marks. The JSONL evidence itself remains
  // untouched; the broken edge is rendered as an orphan in this derived view.
  const visitState = new Uint8Array(entries.length); // 0 new, 1 visiting, 2 done
  for (let start = 0; start < entries.length; start++) {
    if (visitState[start] !== 0) continue;
    const path: number[] = [];
    let cursor: number | undefined = start;
    while (cursor !== undefined && visitState[cursor] === 0) {
      visitState[cursor] = 1;
      path.push(cursor);
      cursor = links.get(cursor)?.parent;
    }
    if (cursor !== undefined && visitState[cursor] === 1) {
      const predecessor = path[path.length - 1]!;
      links.delete(predecessor);
      orphaned.add(predecessor);
    }
    for (const index of path) visitState[index] = 2;
  }

  const children = new Map<number, number[]>();
  const roots: Array<{
    index: number;
    relation: ToolInvocationCausalRelation;
  }> = [];
  entries.forEach((_row, index) => {
    const link = links.get(index);
    if (link) {
      const list = children.get(link.parent) ?? [];
      list.push(index);
      children.set(link.parent, list);
    } else {
      roots.push({ index, relation: orphaned.has(index) ? "orphan" : "root" });
    }
  });

  const out: ToolInvocationCausalRow[] = [];
  // Iterative pre-order traversal: the ledger is derived from untrusted durable
  // history, so a pathological nested chain must not become a stack overflow.
  const stack: Array<{
    index: number;
    depth: number;
    relation: ToolInvocationCausalRelation;
  }> = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    stack.push({
      index: roots[i]!.index,
      depth: 0,
      relation: roots[i]!.relation,
    });
  }
  while (stack.length > 0) {
    const node = stack.pop()!;
    const entry = entries[node.index]!;
    out.push({
      entry,
      depth: node.depth,
      relation: node.relation,
      childCount: children.get(node.index)?.length ?? 0,
      matched: matchedEntries ? matchedEntries.has(entry) : true,
    });
    const directChildren = children.get(node.index) ?? [];
    for (let i = directChildren.length - 1; i >= 0; i--) {
      const child = directChildren[i]!;
      stack.push({
        index: child,
        depth: node.depth + 1,
        relation: links.get(child)?.relation ?? "orphan",
      });
    }
  }
  return out;
}

export interface ToolInvocationTimelineScale {
  startAt: number;
  endAt: number;
  spanMs: number;
}

export interface ToolInvocationTimelineSegment {
  leftPct: number;
  widthPct: number;
}

/** Compute the shared time window for a waterfall view from lifecycle evidence
 * only. Returns undefined when the rows do not contain at least two distinct
 * timestamps; the UI must not invent a time axis in that case. */
export function buildToolInvocationTimelineScale(entries: readonly ToolInvocationLedgerEntry[]): ToolInvocationTimelineScale | undefined {
  let startAt = Number.POSITIVE_INFINITY;
  let endAt = Number.NEGATIVE_INFINITY;
  for (const row of entries) {
    if (row.startedAt !== undefined) startAt = Math.min(startAt, row.startedAt);
    if (row.finishedAt !== undefined) endAt = Math.max(endAt, row.finishedAt);
  }
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) return undefined;
  return { startAt, endAt, spanMs: endAt - startAt };
}

/** Position one completed/terminated invocation inside the shared waterfall.
 * Incomplete rows without terminal timing return undefined rather than implying
 * that they are still running. Zero-duration rows receive a small visual width
 * only after their mathematical position has been computed. */
export function toolInvocationTimelineSegment(row: ToolInvocationLedgerEntry, scale: ToolInvocationTimelineScale): ToolInvocationTimelineSegment | undefined {
  if (row.startedAt === undefined || row.finishedAt === undefined || row.finishedAt < row.startedAt) {
    return undefined;
  }
  const rawLeft = ((row.startedAt - scale.startAt) / scale.spanMs) * 100;
  const rawWidth = ((row.finishedAt - row.startedAt) / scale.spanMs) * 100;
  const leftPct = Math.max(0, Math.min(100, rawLeft));
  const widthPct = Math.max(0.5, Math.min(100 - leftPct, rawWidth));
  return { leftPct, widthPct };
}

/** Stable input-free key used by thin clients for selection and collapse state. */
export function toolInvocationLedgerEntryKey(row: ToolInvocationLedgerEntry): string {
  return `${row.subagentSessionId ?? "main"}:${row.parentToolCallId ?? "root"}:${row.invocationId}`;
}

export interface ToolInvocationCausalDisplayRow extends ToolInvocationCausalRow {
  collapsed: boolean;
  /** Direct + transitive descendants hidden because this row is collapsed. */
  hiddenDescendants: number;
}

/** Apply collapsible-tree visibility to causal rows. Rows themselves are never
 * reordered or mutated; descendants of collapsed rows are omitted and the parent
 * reports how much evidence was hidden. */
export function collapseToolInvocationCausalRows(
  rows: readonly ToolInvocationCausalRow[],
  collapsedKeys: ReadonlySet<string>,
): ToolInvocationCausalDisplayRow[] {
  const out: ToolInvocationCausalDisplayRow[] = [];
  const hiddenAtDepths: number[] = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    while (hiddenAtDepths.length > 0 && row.depth <= hiddenAtDepths[hiddenAtDepths.length - 1]!) {
      hiddenAtDepths.pop();
    }
    if (hiddenAtDepths.length > 0) continue;
    const collapsed = row.childCount > 0 && collapsedKeys.has(toolInvocationLedgerEntryKey(row.entry));
    let hiddenDescendants = 0;
    if (collapsed) {
      hiddenAtDepths.push(row.depth);
      let end = index + 1;
      while (end < rows.length && rows[end]!.depth > row.depth) {
        hiddenDescendants++;
        end++;
      }
    }
    out.push({ ...row, collapsed, hiddenDescendants });
  }
  return out;
}

/** Select rows for an interactive causal view. Outcome/text filters keep the
 * ancestors of matching rows as unmatched context; `--limit` is applied to the
 * matching rows before that ancestor expansion. No tool input is inspected. */
export function selectToolInvocationCausalRows(entries: readonly ToolInvocationLedgerEntry[], query: ToolInvocationLedgerQuery): ToolInvocationCausalRow[] {
  const matched = filterToolInvocationLedger(entries, query);
  const selectiveFilter = query.outcome !== undefined || query.text !== undefined || query.limit !== undefined;
  if (!selectiveFilter) return buildToolInvocationCausalRows(matched);

  const visible = new Set<ToolInvocationLedgerEntry>(matched);
  const lookup = new Map<string, ToolInvocationLedgerEntry>();
  for (const row of entries) {
    const key = invocationNodeKey(row.subagentSessionId, row.invocationId);
    if (!lookup.has(key)) lookup.set(key, row);
  }
  for (const row of matched) {
    let cursor: ToolInvocationLedgerEntry = row;
    const seen = new Set<ToolInvocationLedgerEntry>([cursor]);
    for (;;) {
      const ref = invocationParentReference(cursor);
      if (!ref) break;
      const parent = lookup.get(invocationNodeKey(ref.sessionId, ref.invocationId));
      if (!parent || seen.has(parent)) break;
      visible.add(parent);
      seen.add(parent);
      cursor = parent;
    }
  }
  const visibleEntries = entries.filter((row) => visible.has(row));
  return buildToolInvocationCausalRows(visibleEntries, new Set(matched));
}

/** Render a compact, input-free diagnostic view of the invocation ledger.
 * This module is intentionally dependency-free so thin browser clients can
 * import the pure `@codepilot/core/invocation-ledger` subpath without pulling
 * in the Node-only core runtime. */
export function formatToolInvocationLedger(entries: readonly ToolInvocationLedgerEntry[], opts: { limit?: number | undefined } = {}): string {
  if (entries.length === 0) return "No tool invocations recorded.";
  const limit = Math.max(1, opts.limit ?? 12);
  const counts = new Map<ToolInvocationOutcome, number>();
  for (const row of entries) counts.set(row.outcome, (counts.get(row.outcome) ?? 0) + 1);
  const summary = (["ok", "error", "rejected", "interrupted", "unknown_outcome", "incomplete"] as const)
    .map((outcome) => `${outcome} ${counts.get(outcome) ?? 0}`)
    .join(" · ");
  const rows = entries.slice(-limit);
  const hidden = entries.length - rows.length;
  const lines = [`Tool invocations: ${entries.length} (${summary})`];
  if (hidden > 0) lines.push(`… ${hidden} earlier invocation${hidden === 1 ? "" : "s"} hidden`);
  const attention = entries.filter((row) => row.outcome === "interrupted" || row.outcome === "unknown_outcome");
  if (attention.length > 0) {
    const verify = attention.filter((row) => row.error?.retryable !== true);
    const retry = attention.filter((row) => row.error?.retryable === true);
    lines.push("Recovery attention:");
    const list = (items: typeof attention): string => {
      const shown = items
        .slice(0, 5)
        .map((row) => `${row.name}[${row.invocationId}]`)
        .join(", ");
      return items.length > 5 ? `${shown}, +${items.length - 5} more` : shown;
    };
    if (verify.length > 0) lines.push(`- verify before replay: ${list(verify)}`);
    if (retry.length > 0) lines.push(`- safe to retry: ${list(retry)}`);
  }
  for (const causal of buildToolInvocationCausalRows(rows)) {
    const row = causal.entry;
    const provenance =
      row.invocation?.source === "mcp"
        ? `mcp:${row.invocation.mcpServer ?? "unknown"}`
        : row.invocation?.source === "plugin"
          ? `plugin:${row.invocation.pluginName ?? "unknown"}`
          : "builtin";
    const parts = [
      provenance,
      ...(row.durationMs !== undefined ? [`${row.durationMs}ms`] : []),
      ...(row.error
        ? [
            `${row.error.code}${
              row.error.retryable
                ? " · retryable"
                : row.error.code === "interrupted" || row.error.code === "outcome_unknown"
                  ? " · verify-before-replay"
                  : " · not-retryable"
            }`,
          ]
        : []),
      ...(row.parentToolCallId ? [`parent ${row.parentToolCallId}`] : []),
      ...(row.subagentParentToolCallId ? [`spawned-by ${row.subagentParentToolCallId}`] : []),
      ...(row.subagentSessionId ? [`subagent ${row.subagentSessionId}`] : []),
      ...(causal.childCount > 0 ? [`${causal.childCount} child${causal.childCount === 1 ? "" : "ren"}`] : []),
      ...(row.recordKind === "legacy" ? ["legacy"] : []),
    ];
    const branch =
      causal.depth === 0 ? (causal.relation === "orphan" ? "! " : "- ") : `${"  ".repeat(causal.depth)}${causal.relation === "subagent" ? "→ " : "↳ "}`;
    lines.push(`${branch}[${row.outcome}] ${row.name} · ${parts.join(" · ")}`);
  }
  return lines.join("\n");
}

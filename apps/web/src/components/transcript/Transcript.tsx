// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
import { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { t } from "../../i18n.js";
import { stepTools, type Block, deriveUsageMetrics, endsInError, formatTokens, groupRows, reconcileBlocks, type TurnPart } from "../../state/selectors.js";
import { stripThinking } from "../../state/stripThinking.js";
import { Markdown } from "../Markdown.js";
import {
  EditUserMessageContext,
  ForkUserMessageContext,
  InsertCodeContext,
  OpenDiffContext,
  HistoryMediaFetchContext,
  MediaImageFetchContext,
  OpenPathContext,
  ResolvePathContext,
  SubagentContext,
  TranscriptSearchContext,
  UndoUserMessageContext,
} from "./contexts.js";
import { SubagentStateIcon } from "./icons.js";
import { ActivityRow, CopyButton, MessageView, MiscRow, ReasoningBlock, SteerChip, ThinkingRow } from "./MessageViews.js";
import { permissionDeferredWhileTypingCopy } from "@codepilot/ui-kit";
import { useComposerTypingBusy } from "./composerTyping.js";
import { PermissionCard } from "./PermissionCard.js";
import { PlanCard, PlanMarker } from "./Plan.js";
import { QuestionCard } from "./QuestionCard.js";
import { SelectionActions } from "./SelectionActions.js";
import { StepGroup, subagentTag } from "./Steps.js";
import { TrackRow } from "./Track.js";
import type { Density, SubagentNav, TranscriptProps } from "./types.js";
import {
  TRANSCRIPT_BACKFILL_BLOCKS,
  TRANSCRIPT_BLOCK_ESTIMATE_PX,
  TRANSCRIPT_MOUNTED_CAP,
  TRANSCRIPT_REVEAL_PX,
  TRANSCRIPT_TAIL_BLOCKS,
  pinnedStartKeyAfterPrepend,
  transcriptWindowAfterScrollDown,
  transcriptWindowRange,
} from "./transcriptWindow.js";

function captureTranscriptAnchor(el: HTMLElement, root: HTMLElement | null, slot: { current: { key: string; offset: number } | null }): void {
  if (!root || slot.current) return;
  const top = el.getBoundingClientRect().top;
  for (const node of root.querySelectorAll<HTMLElement>("[data-block-key]")) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom <= top + 1) continue;
    const key = node.dataset.blockKey;
    if (!key) continue;
    slot.current = { key, offset: rect.top - top };
    return;
  }
}

function escapeBlockKey(key: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(key) : key.replace(/"/g, "");
}

function blockSearchText(block: Block): string {
  if (block.kind === "message") return block.msg.text;
  if (block.kind === "assistant_turn") {
    return block.parts
      .map((part) => {
        if (part.kind === "message" || part.kind === "steer") return part.msg.text;
        if (part.kind === "steps") {
          return stepTools(part)
            .map((tool) => `${tool.name} ${tool.result ?? ""}`)
            .join("\n");
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

type TurnUsage = {
  input: number;
  output: number;
  cache: number;
  costUSD: number;
};

// Per-turn consumption for the footer whisper: cost and model ride the
// message's own action row. Usage rows carry one provider request each — a
// turn can hold several — so accumulate lane-wise. Buckets close at the next
// user message; a user turn whose reply produced no usage rows forms no
// bucket, keeping bucket order aligned with the assistant_turn blocks that
// actually render.
function computeTurnUsages(rows: TranscriptProps["rows"]): TurnUsage[] {
  const buckets: TurnUsage[] = [];
  let open: TurnUsage | null = null;
  let sawAssistant = false;
  const close = () => {
    if (open && sawAssistant) buckets.push(open);
    open = null;
    sawAssistant = false;
  };
  for (const r of rows) {
    if (r.kind === "message" && r.msg.role === "user") {
      close();
    } else if (r.kind === "message" && r.msg.role === "assistant") {
      sawAssistant = true;
    } else if (r.kind === "usage") {
      if (!open) open = { input: 0, output: 0, cache: 0, costUSD: 0 };
      const u = r.usage;
      open.input += u.input ?? 0;
      open.output += u.output ?? 0;
      open.cache += (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      open.costUSD += u.costUSD ?? 0;
    }
  }
  close();
  return buckets;
}

function useTranscriptWindow({
  blocks,
  scrollContainerRef,
  rootRef,
  revealAll,
}: {
  blocks: Block[];
  scrollContainerRef?: React.RefObject<HTMLDivElement | null> | undefined;
  rootRef: React.RefObject<HTMLDivElement | null>;
  revealAll: boolean;
}): { start: number; end: number } {
  const search = useContext(TranscriptSearchContext);
  // Search and print still walk the row model, but the mounted DOM stays
  // inside TRANSCRIPT_MOUNTED_CAP so a long session cannot grow without bound.
  const searchQuery = search?.query?.trim() ?? "";
  const [revealStartKey, setRevealStartKey] = useState<string | null>(null);
  const pendingAnchor = useRef<{ key: string; offset: number } | null>(null);
  const pinned = useRef(false);
  const prevKeys = useRef<string[]>([]);
  const prevStart = useRef(0);
  useEffect(() => {
    setRevealStartKey(null);
    pinned.current = false;
    prevKeys.current = [];
    prevStart.current = 0;
  }, []);
  const blockKeys = blocks.map((block) => block.key);
  const prependPin = pinnedStartKeyAfterPrepend(prevKeys.current, blockKeys, prevStart.current, revealStartKey, pinned.current);
  const startKey = revealStartKey ?? prependPin;
  const searchAnchor = searchQuery
    ? (blocks.find((block) => {
        const hay = blockSearchText(block);
        return search?.caseSensitive ? hay.includes(searchQuery) : hay.toLowerCase().includes(searchQuery.toLowerCase());
      })?.key ?? startKey)
    : startKey;
  const range = transcriptWindowRange(blockKeys, searchAnchor, TRANSCRIPT_TAIL_BLOCKS, TRANSCRIPT_MOUNTED_CAP);
  const start = range.start;
  const end = range.end;
  if (
    !revealAll &&
    pinned.current &&
    scrollContainerRef?.current &&
    (start < prevStart.current || (prevKeys.current[0] !== undefined && blockKeys[0] !== prevKeys.current[0]))
  ) {
    captureTranscriptAnchor(scrollContainerRef.current, rootRef.current, pendingAnchor);
  }
  useEffect(() => {
    const el = scrollContainerRef?.current;
    if (!el || revealAll) return;
    const onScroll = (): void => {
      const fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      pinned.current = fromBottom >= 80;
      if (fromBottom < 80) {
        if (revealStartKey) setRevealStartKey(null);
        return;
      }
      if (el.scrollTop <= TRANSCRIPT_REVEAL_PX && start > 0) {
        const next = Math.max(0, start - TRANSCRIPT_BACKFILL_BLOCKS);
        const key = blocks[next]?.key;
        if (!key || key === revealStartKey) return;
        captureTranscriptAnchor(el, rootRef.current, pendingAnchor);
        setRevealStartKey(key);
        return;
      }
      if (fromBottom <= TRANSCRIPT_REVEAL_PX && end < blocks.length) {
        const next = transcriptWindowAfterScrollDown(blockKeys, start, TRANSCRIPT_MOUNTED_CAP);
        const key = blocks[next.start]?.key;
        if (!key || key === revealStartKey) return;
        captureTranscriptAnchor(el, rootRef.current, pendingAnchor);
        setRevealStartKey(next.end >= blocks.length ? null : key);
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [scrollContainerRef, blocks, start, end, revealStartKey, blockKeys, revealAll, rootRef.current]);
  useLayoutEffect(() => {
    prevKeys.current = blocks.map((block) => block.key);
    prevStart.current = start;
    if (prependPin && prependPin !== revealStartKey) setRevealStartKey(prependPin);
    const el = scrollContainerRef?.current;
    const anchor = pendingAnchor.current;
    if (el && anchor && rootRef.current) {
      const node = rootRef.current.querySelector<HTMLElement>(`[data-block-key="${escapeBlockKey(anchor.key)}"]`);
      if (node) {
        const offset = node.getBoundingClientRect().top - el.getBoundingClientRect().top;
        el.scrollTop += offset - anchor.offset;
      }
      pendingAnchor.current = null;
    }
    if (!el || revealAll) return;
    if (el.scrollHeight <= el.clientHeight + 8 && start > 0) {
      const key = blocks[Math.max(0, start - TRANSCRIPT_BACKFILL_BLOCKS)]?.key;
      if (key) setRevealStartKey(key);
    }
  }, [blocks, start, prependPin, revealStartKey, scrollContainerRef, rootRef, revealAll]);
  return { start, end };
}

function PendingPermissions({
  permissions,
  permission,
  composerTyping,
  onDecide,
}: {
  permissions: TranscriptProps["permissions"];
  permission: TranscriptProps["permission"];
  composerTyping: boolean;
  onDecide: TranscriptProps["onDecide"];
}): React.ReactElement {
  const pendingPermissions = permissions ?? (permission ? [permission] : []);
  if (pendingPermissions.length > 0 && composerTyping) {
    return (
      <div className="rounded-sm border border-[var(--color-warn)]/30 bg-[var(--color-warn-dim)] px-3 py-2 text-[12px] text-[var(--color-warn)]">
        {t(permissionDeferredWhileTypingCopy())}
      </div>
    );
  }
  return (
    <>
      {pendingPermissions.length > 1 ? (
        <div className="rounded-sm border border-[var(--color-warn)]/30 bg-[var(--color-warn-dim)] px-3 py-2 text-[12px] text-[var(--color-warn)]">
          {t("$COUNT approvals are pending; approve each one independently — approved work can start immediately").replace(
            "$COUNT",
            String(pendingPermissions.length),
          )}
        </div>
      ) : null}
      {pendingPermissions.map((req, index) => (
        <PermissionCard key={req.requestId} req={req} onDecide={onDecide} autoFocus={index === 0} />
      ))}
    </>
  );
}

export function Transcript(props: TranscriptProps): React.ReactElement {
  const [viewing, setViewing] = useState<{ toolCallId: string; index: number } | undefined>();
  const runs = props.subagents ?? {};

  // Undo anchors to the LAST real user message: the snapshot undo pops the
  // latest turn, whose prompt is that message. Steer injections are user-role
  // too but do not open a turn — excluding them keeps the anchor honest.
  const undoAnchor = useMemo(() => {
    if (!props.onUndoUserTurn) return undefined;
    for (let i = props.rows.length - 1; i >= 0; i--) {
      const r = props.rows[i]!;
      if (r.kind === "message" && r.msg.role === "user" && !r.msg.steer && r.msg.text.trim() !== "") {
        return { messageId: r.msg.id, undo: props.onUndoUserTurn };
      }
    }
    return undefined;
  }, [props.rows, props.onUndoUserTurn]);
  const run = viewing ? runs[viewing.toolCallId]?.find((r) => r.index === viewing.index) : undefined;

  // Remember each view's scroll offset so drilling into a sub-agent and back
  // does not drag the main task view to the sub-agent's position. Keyed by
  // `${sessionId}:main` or `${sessionId}:${toolCallId}:${index}`.
  const scrollRef = props.scrollContainerRef;
  const sessionScope = props.sessionId ?? "";
  const savedScroll = useRef<Map<string, number>>(new Map());
  const prevKey = useRef<string>(`${sessionScope}:main`);
  const skipRestore = useRef(false);
  const viewKey = viewing ? `${sessionScope}:${viewing.toolCallId}:${viewing.index}` : `${sessionScope}:main`;
  // Leave any sub-agent drill-down when the session changes. Sticky scroll
  // owns landing at the bottom — do not restore a previous view's offset.
  useEffect(() => {
    skipRestore.current = true;
    setViewing(undefined);
    prevKey.current = `${sessionScope}:main`;
  }, [sessionScope]);
  const open = (toolCallId: string, index: number): void => {
    const el = scrollRef?.current;
    if (el) savedScroll.current.set(prevKey.current, el.scrollTop);
    setViewing({ toolCallId, index });
  };
  const back = (): void => {
    const el = scrollRef?.current;
    if (el) savedScroll.current.set(prevKey.current, el.scrollTop);
    setViewing(undefined);
  };
  useEffect(() => {
    if (skipRestore.current) {
      skipRestore.current = false;
      prevKey.current = viewKey;
      return;
    }
    const el = scrollRef?.current;
    if (!el) return;
    // Restore after the new view has laid out; default sub-agent views to the
    // top (where their first message is) and the main view to its saved spot.
    const isMain = viewKey.endsWith(":main");
    const target = savedScroll.current.get(viewKey) ?? (isMain ? el.scrollTop : 0);
    requestAnimationFrame(() => {
      el.scrollTop = target;
    });
    prevKey.current = viewKey;
  }, [viewKey, scrollRef]);

  const nav: SubagentNav = { runs, open };

  if (!run) {
    return (
      <OpenPathContext.Provider value={props.onOpenPath}>
        <OpenDiffContext.Provider value={props.onOpenDiff}>
          <HistoryMediaFetchContext.Provider value={props.fetchHistoryMedia}>
            <MediaImageFetchContext.Provider value={props.fetchWorkspaceImage}>
              <ResolvePathContext.Provider value={props.resolveWorkspacePath}>
                <InsertCodeContext.Provider value={props.onInsertCode}>
                  <ForkUserMessageContext.Provider value={props.onForkUserMessage}>
                    <EditUserMessageContext.Provider value={props.onEditUserMessage}>
                      <UndoUserMessageContext.Provider value={undoAnchor}>
                        <SubagentContext.Provider value={nav}>
                          <MainTranscript {...props} />
                        </SubagentContext.Provider>
                      </UndoUserMessageContext.Provider>
                    </EditUserMessageContext.Provider>
                  </ForkUserMessageContext.Provider>
                </InsertCodeContext.Provider>
              </ResolvePathContext.Provider>
            </MediaImageFetchContext.Provider>
          </HistoryMediaFetchContext.Provider>
        </OpenDiffContext.Provider>
      </OpenPathContext.Provider>
    );
  }
  return (
    <OpenPathContext.Provider value={props.onOpenPath}>
      <OpenDiffContext.Provider value={props.onOpenDiff}>
        <HistoryMediaFetchContext.Provider value={props.fetchHistoryMedia}>
          <MediaImageFetchContext.Provider value={props.fetchWorkspaceImage}>
            <ResolvePathContext.Provider value={props.resolveWorkspacePath}>
              <div className="flex flex-col gap-3">
                <div className="sticky top-0 z-10 flex items-center gap-2 rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] px-3 py-2 text-[12px]">
                  <button
                    type="button"
                    onClick={back}
                    className="shrink-0 rounded-sm px-1.5 py-0.5 font-medium text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)]"
                  >
                    ← {t("Back to main task")}
                  </button>
                  <SubagentStateIcon state={run.state} />
                  <span className="min-w-0 truncate text-[var(--color-ink)]" title={run.objective}>
                    {t("Subtask")} {subagentTag(viewing!.toolCallId, run)}: {run.objective}
                  </span>
                  {(() => {
                    const usage = run.view.usage;
                    if (usage.input <= 0 && usage.output <= 0 && (usage.cacheRead ?? 0) <= 0 && (usage.cacheWrite ?? 0) <= 0) return null;
                    const m = deriveUsageMetrics(usage);
                    const breakdown = `${t("tokens")}: ${t("in")} ${formatTokens(m.input)} · ${t("out")} ${formatTokens(m.output)}${m.cache > 0 ? ` · ${t("cache")} ${formatTokens(m.cache)}` : ""}`;
                    return (
                      <span className="ml-auto shrink-0 text-[11px] text-[var(--color-ink-faint)]" title={breakdown}>
                        {formatTokens(m.total)} {t("tokens")}
                      </span>
                    );
                  })()}
                </div>
                <Transcript
                  {...props}
                  rows={run.view.rows}
                  status={run.state === "running" ? "thinking" : "idle"}
                  activity={run.view.activity}
                  subagents={run.view.subagents}
                  planInline
                />
              </div>
            </ResolvePathContext.Provider>
          </MediaImageFetchContext.Provider>
        </HistoryMediaFetchContext.Provider>
      </OpenDiffContext.Provider>
    </OpenPathContext.Provider>
  );
}

function MainTranscript({
  rows,
  status,
  permission,
  permissions,
  question,
  activity,
  plan,
  density = "comfortable",
  planInline = true,
  onDecide,
  onAnswer,
  onRetry,
  onAddToChat,
  scrollContainerRef,
  revealAll: revealAllProp,
}: TranscriptProps): React.ReactElement {
  const composerTyping = useComposerTypingBusy();
  // Grouping is O(rows); memoize so it only recomputes when the rows array
  // identity changes, not on every status/activity re-render during streaming.
  // The reconciliation pass then preserves block object identity for every
  // block whose inputs are unchanged — during streaming that is everything
  // except the live tail — so memoized block renderers skip the stable prefix
  // instead of re-rendering the whole transcript per commit.
  const blocksRef = useRef<{
    rows: Parameters<typeof groupRows>[0];
    blocks: Block[];
  } | null>(null);
  const blocks = useMemo(() => {
    const grouped = reconcileBlocks(blocksRef.current?.blocks, groupRows(rows));
    blocksRef.current = { rows, blocks: grouped };
    return grouped;
  }, [rows]);
  // Per-turn consumption for the footer whisper: cost and model ride the
  // message's own action row.
  const turnUsages = useMemo(() => computeTurnUsages(rows), [rows]);
  const rootRef = useRef<HTMLDivElement>(null);
  // Search and print still walk the row model, but the mounted DOM stays
  // inside TRANSCRIPT_MOUNTED_CAP so a long session cannot grow without bound.
  void revealAllProp;
  const revealAll = false;
  const { start, end } = useTranscriptWindow({
    blocks,
    scrollContainerRef,
    rootRef,
    revealAll,
  });
  const busy = status !== "idle";

  const last = blocks[blocks.length - 1];
  const lastTurn = last?.kind === "assistant_turn" ? last : undefined;
  const toolsRunning = lastTurn?.parts.some((p) => p.kind === "steps" && stepTools(p).some((x) => x.status === "running")) ?? false;
  const answerStreaming = lastTurn?.parts.some((p) => p.kind === "message" && p.msg.streaming) ?? false;
  const retrying = lastTurn?.parts.some((p) => p.kind === "row" && p.row.kind === "retry") ?? false;
  // Server activity snapshots go quiet during long foreground commands and
  // provider-side generation, but the rows themselves carry the truth — a
  // running tool IS activity. Synthesize the snapshot locally so a five-minute
  // command never reads as dead air.
  const effectiveActivity = useMemo(() => {
    if (activity || !toolsRunning || !lastTurn) return activity;
    const running = lastTurn.parts.flatMap((p) => (p.kind === "steps" ? stepTools(p).filter((x) => x.status === "running") : []));
    if (running.length === 0) return activity;
    const since = Math.min(...running.map((x) => x.startedAt ?? Date.now()));
    return {
      phase: "tools" as const,
      since,
      tools: running.map((x) => x.name),
    };
  }, [activity, toolsRunning, lastTurn]);
  const showThinking = status === "thinking" && !answerStreaming && !retrying && (!toolsRunning || effectiveActivity?.phase === "tools");
  const canRetry = !busy && endsInError(rows);
  // Layouts pass onRetry as an inline arrow — a fresh identity per commit,
  // which would defeat the memoized block renderers below. Forwarding through
  // a ref keeps the identity stable across renders.
  const onRetryRef = useRef(onRetry);
  onRetryRef.current = onRetry;
  const stableRetry = useMemo(() => () => onRetryRef.current(), []);

  return (
    <div
      ref={rootRef}
      className="cp-transcript relative flex flex-col"
      role="log"
      aria-label={t("Conversation")}
      aria-live="polite"
      aria-relevant="additions text"
    >
      {start > 0 && !revealAll ? <div aria-hidden="true" style={{ height: start * TRANSCRIPT_BLOCK_ESTIMATE_PX }} /> : null}
      {(() => {
        let turnOrdinal = -1;
        for (let i = 0; i < start; i++) {
          if (blocks[i]!.kind === "assistant_turn") turnOrdinal += 1;
        }
        return blocks.slice(start, end).map((b, vis) => {
          const i = start + vis;
          if (b.kind === "assistant_turn") turnOrdinal += 1;
          const usage = b.kind === "assistant_turn" ? turnUsages[turnOrdinal] : undefined;
          return (
            <div key={b.key} data-block-key={b.key}>
              <BlockView
                block={b}
                density={density}
                planInline={planInline}
                isLast={i === blocks.length - 1}
                busy={busy}
                canRetry={canRetry && i === blocks.length - 1}
                onRetry={stableRetry}
                turnUsage={usage}
              />
            </div>
          );
        });
      })()}
      {end < blocks.length && !revealAll ? (
        <div
          aria-hidden="true"
          style={{
            height: (blocks.length - end) * TRANSCRIPT_BLOCK_ESTIMATE_PX,
          }}
        />
      ) : null}
      {showThinking && (
        <TrackRow>
          <ActivityRow activity={effectiveActivity} plan={plan} />
        </TrackRow>
      )}
      {status === "compacting" && (
        <TrackRow>
          <ThinkingRow label={t("Compacting context")} />
        </TrackRow>
      )}
      <PendingPermissions permissions={permissions} permission={permission} composerTyping={composerTyping} onDecide={onDecide} />
      {question && <QuestionCard req={question} onAnswer={onAnswer} />}
      <SelectionActions rootRef={rootRef} onAddToChat={onAddToChat} />
    </div>
  );
}

// Memoized: with identity-stable blocks, every settled row skips re-rendering
// during streaming — per-commit work tracks the mutating tail instead of the
// whole transcript. All props are primitives, identity-stable blocks, or the
// ref-stabilized retry callback, so the default shallow compare is sound.
const BlockView = memo(function BlockView({
  block,
  density,
  planInline,
  isLast,
  busy,
  canRetry,
  onRetry,
  turnUsage,
}: {
  block: Block;
  density: Density;
  planInline: boolean;
  isLast: boolean;
  busy: boolean;
  canRetry: boolean;
  onRetry(): void;
  turnUsage?: { input: number; output: number; cache: number; costUSD: number };
}): React.ReactElement | null {
  switch (block.kind) {
    case "message":
      return <MessageView msg={block.msg} density={density} at={block.at} />;
    case "row":
      return <MiscRow row={block.row} canRetry={false} onRetry={onRetry} />;
    case "assistant_turn":
      return (
        <AssistantTurnView
          parts={block.parts}
          density={density}
          planInline={planInline}
          live={isLast && busy}
          canRetry={canRetry}
          turnUsage={turnUsage}
          onRetry={onRetry}
        />
      );
  }
});

/** One left avatar for the whole post-user turn (tools + all assistant texts). */
function AssistantTurnView({
  parts,
  density,
  planInline,
  live,
  canRetry,
  onRetry,
  turnUsage,
}: {
  parts: TurnPart[];
  density: Density;
  planInline: boolean;
  live: boolean;
  canRetry: boolean;
  onRetry(): void;
  turnUsage?: { input: number; output: number; cache: number; costUSD: number };
}): React.ReactElement | null {
  const onOpenPath = useContext(OpenPathContext);
  const onInsertCode = useContext(InsertCodeContext);
  if (parts.length === 0) return null;
  const messages = parts.filter((p): p is Extract<typeof p, { kind: "message" }> => p.kind === "message");
  const streaming = messages.some((m) => m.msg.streaming);
  const copyText = messages
    .map((m) => stripThinking(m.msg.text))
    .filter((t) => t.trim() !== "")
    .join("\n\n");
  const model = [...messages].reverse().find((m) => m.msg.model)?.msg.model;

  return (
    <div className="group animate-fade-in">
      {parts.map((p, i) => {
        switch (p.kind) {
          case "message": {
            // Assistant prose always renders in full. Only the reasoning block
            // above it is collapsible; folding prose by its position in the turn
            // hides corrections and fresh conclusions behind a one-line preview.
            return (
              <TrackRow key={p.msg.id}>
                <div className="py-0.5">
                  {p.msg.reasoning ? <ReasoningBlock text={p.msg.reasoning} streaming={p.msg.streaming ?? false} /> : null}
                  <Markdown text={p.msg.text} onOpenPath={onOpenPath} onInsertCode={onInsertCode} final={!p.msg.streaming} />
                  {p.msg.streaming && <span className="ml-0.5 inline-block h-4 w-1.5 animate-breathe rounded-sm bg-[var(--color-accent)] align-text-bottom" />}
                </div>
              </TrackRow>
            );
          }
          case "steer":
            return (
              <TrackRow key={`steer-${p.msg.id}`}>
                <div className="py-0.5">
                  <SteerChip text={p.msg.text} density={density} />
                </div>
              </TrackRow>
            );
          case "steps": {
            const firstItem = p.items[0];
            const key = firstItem?.type === "tool" ? firstItem.tool.id : firstItem?.type === "thinking" ? firstItem.key : i;
            return <StepGroup key={`s-${key}`} items={p.items} live={live} />;
          }
          case "plan":
            return (
              <TrackRow key={`p-${i}`}>
                <div className="py-0.5">{p.latest && planInline ? <PlanCard steps={p.steps} /> : <PlanMarker steps={p.steps} />}</div>
              </TrackRow>
            );
          case "row":
            return (
              <TrackRow key={`r-${p.row.kind}-${p.row.at}`}>
                <MiscRow row={p.row} canRetry={canRetry && i === parts.length - 1} onRetry={onRetry} />
              </TrackRow>
            );
        }
        return null;
      })}
      {!streaming && (copyText || model) && (
        <TrackRow>
          <div className="flex h-5 items-center gap-2 text-[11px] text-[var(--color-ink-faint)]">
            {copyText ? <CopyButton text={copyText} /> : null}
            {turnUsage && turnUsage.input + turnUsage.output + turnUsage.cache > 0 ? (
              <span
                title={`${t("tokens")}: ${t("in")} ${formatTokens(turnUsage.input)} · ${t("out")} ${formatTokens(turnUsage.output)}${turnUsage.cache > 0 ? ` · ${t("cache")} ${formatTokens(turnUsage.cache)}` : ""}${turnUsage.costUSD > 0 ? ` · $${turnUsage.costUSD.toFixed(3)}` : ""}`}
              >
                {t("consumed")} ✧{formatTokens(turnUsage.input + turnUsage.output + turnUsage.cache)}
              </span>
            ) : null}
            {model && <span className="font-mono">⚡{model}</span>}
          </div>
        </TrackRow>
      )}
    </div>
  );
}

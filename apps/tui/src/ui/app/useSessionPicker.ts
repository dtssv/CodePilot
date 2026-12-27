// Session picker overlay logic: the /resume session picker (search corpus,
// tree grouping, pin/archive/rename/delete actions), the /tree branch
// navigator, and the shared resume/load plumbing.

import { reasoningEffortFromChoice } from "@codepilot/config/reasoningEffort.js";
import { type BranchFilterMode, type BranchNodeSummary, buildBranchRows, summarizeBranchEvent } from "@codepilot/contracts/branchTreeView.js";
import type { PermissionMode, RichSessionSummary, SessionPublic } from "@codepilot/core";
import { resumeNoticeCopy } from "@codepilot/ui-kit";
import React from "react";
import { t } from "../../i18n.js";

function sameCwd(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b || a === "(unknown)" || b === "(unknown)") return false;
  const norm = (cwd: string): string => {
    const t = cwd.trim();
    if (!t || t === "/") return t || "/";
    return t.replace(/\/+$/, "");
  };
  return norm(a) === norm(b);
}

import type { GoalBridge, PermissionBridge, QuestionBridge, SessionController } from "../controller.js";
import { loadReasoningPref } from "../reasoningPref.js";
import type { SelectAction, SelectMenuSearch, SelectOption } from "../SelectMenu.js";
import { filterSessions } from "../sessionSearch.js";
import { flattenSessionTree, hasAnyLineage } from "../sessionTree.js";
import type { TuiAction } from "../stateCore.js";
import { shortPath } from "../theme.js";

export interface SessionPickerOverlay {
  title: string;
  options: SelectOption[];
  current?: string;
  emptyText?: string;
  actions?: readonly SelectAction[];
  search?: SelectMenuSearch;
  onPick: (value: string) => void;
}

export interface SessionPickerTextOverlay {
  title: string;
  placeholder?: string;
  initialValue?: string;
  allowEmptySubmit?: boolean;
  onSubmit: (text: string) => void;
  onCancel?: () => void;
}

export interface SessionPickerCtx {
  controller: SessionController;
  session: SessionPublic;
  setSession: (s: SessionPublic) => void;
  dispatch: React.Dispatch<TuiAction>;
  permissionBridge: PermissionBridge;
  questionBridge: QuestionBridge;
  goalBridge: GoalBridge;
  permissionMode: PermissionMode;
  setSelectOverlay: (o: SessionPickerOverlay | null) => void;
  setTextOverlay: (o: SessionPickerTextOverlay | null) => void;
  refreshTranscript: () => void;
}

type PickerSearchState = {
  query: string;
  corpus: Map<string, string>;
  generation: number;
};

type PickerRuntime = SessionPickerCtx & {
  deleteArmRef: React.MutableRefObject<string | null>;
  pickerSearchRef: React.MutableRefObject<PickerSearchState>;
};

async function loadResumeSessionsImpl(controller: SessionController): Promise<RichSessionSummary[]> {
  if (controller.kind === "mock") {
    const ss = await controller.listSessions();
    return ss.map((s) => ({ ...s, messageCount: 0 }));
  }
  const all = controller.kind === "remote" ? await controller.listSessions() : await controller.core.listSessions(); // no cwd filter — read the whole sessions dir
  const here = controller.cwd;
  all.sort((a, b) => {
    const aHere = sameCwd(a.cwd, here) ? 0 : 1;
    const bHere = sameCwd(b.cwd, here) ? 0 : 1;
    if (aHere !== bHere) return aHere - bHere;
    return b.updatedAt - a.updatedAt;
  });
  return all;
}

/** Swap the live session for one loaded from disk (in-process /resume). */
async function resumeSessionByIdImpl(id: string, ctx: PickerRuntime): Promise<void> {
  const { controller, session, dispatch, permissionBridge, questionBridge, goalBridge, setSession } = ctx;
  const state = { permissionMode: ctx.permissionMode };
  if (controller.kind === "mock") {
    dispatch({
      type: "set-notice",
      text: "Resume is not available in mock mode.",
    });
    return;
  }
  try {
    let next: SessionPublic;
    if (controller.kind === "remote") {
      // Follow the server's live instance — same stream as the web.
      next = await controller.openSession(id);
    } else {
      const core = controller.core;
      const all = await core.listSessions();
      const meta = all.find((s) => s.id === id);
      const resumeCwd = meta?.cwd && meta.cwd !== "(unknown)" ? meta.cwd : controller.cwd;
      const config = await core.loadConfig(resumeCwd);
      try {
        next = await core.createSession({
          cwd: resumeCwd,
          config,
          sessionId: id,
          onPermissionRequest: (req) => permissionBridge.waitDecision(req),
          onAskUser: (req) => questionBridge.waitAnswers(req),
          onGoalRequest: (req) => goalBridge.request(id, req),
        });
      } catch (err: unknown) {
        // Another process holds the write lease — attach to its daemon when
        // the lock carries a redirect url (shared multi-client path).
        const locked = err instanceof Error && err.name === "SessionLockedError" ? (err as Error & { owner?: { url?: string; token?: string } }) : null;
        if (locked?.owner?.url) {
          const { RemoteSession } = await import("../../remoteSession.js");
          next = (await RemoteSession.connect({
            url: locked.owner.url,
            token: locked.owner.token,
            cwd: resumeCwd,
            sessionId: id,
            onPermissionRequest: (req) => permissionBridge.waitDecision(req),
            onAskUser: (req) => questionBridge.waitAnswers(req),
          })) as unknown as SessionPublic;
        } else if (locked) {
          next = await core.createSession({
            cwd: resumeCwd,
            config,
            sessionId: id,
            readOnly: true,
            onPermissionRequest: (req) => permissionBridge.waitDecision(req),
            onAskUser: (req) => questionBridge.waitAnswers(req),
            onGoalRequest: (req) => goalBridge.request(id, req),
          });
        } else {
          throw err;
        }
      }
    }
    const prev = session;
    dispatch({ type: "clear" });
    setSession(next);
    dispatch({
      type: "init",
      sessionId: next.id,
      cwd: next.getCwd(),
      model: next.models.getModel(),
      permissionMode: state.permissionMode,
      agentMode: next.modes.getAgentMode(),
      reasoningEffort: reasoningEffortFromChoice(loadReasoningPref(next.models.getModel(), next.models.getProviderId())),
    });
    dispatch({
      type: "set-notice",
      text: resumeNoticeCopy({ kind: "picked", cwd: next.getCwd() }),
    });
    void prev.lifecycle.dispose().catch(() => undefined);
  } catch (err: unknown) {
    dispatch({
      type: "set-notice",
      text: `Resume failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

async function pinSessionFromPicker(ss: RichSessionSummary[], ctx: PickerRuntime, id: string, refresh: () => Promise<void>): Promise<void> {
  const row = ss.find((x) => x.id === id);
  const next = !row?.pinned;
  try {
    if (ctx.controller.kind === "remote") await ctx.controller.setSessionPinned(id, next);
    else if (ctx.controller.kind === "core") await ctx.controller.core.setSessionPinned(id, next);
    else {
      ctx.dispatch({
        type: "set-notice",
        text: "Pin is not available in mock mode",
      });
      return;
    }
    ctx.dispatch({
      type: "set-notice",
      text: next ? t("Pinned — this session is the workspace's pinned one (any previous pin cleared)") : "Unpinned",
    });
  } catch (err: unknown) {
    ctx.dispatch({
      type: "set-notice",
      text: `Pin failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }
  ctx.setSelectOverlay(null);
  await refresh();
}

async function archiveSessionFromPicker(ss: RichSessionSummary[], ctx: PickerRuntime, id: string, refresh: () => Promise<void>): Promise<void> {
  const row = ss.find((x) => x.id === id);
  const next = !row?.archived;
  try {
    if (ctx.controller.kind === "remote") await ctx.controller.setSessionArchived(id, next);
    else if (ctx.controller.kind === "core") await ctx.controller.core.setSessionArchived(id, next);
    else {
      ctx.dispatch({
        type: "set-notice",
        text: "Archive is not available in mock mode",
      });
      return;
    }
    ctx.dispatch({
      type: "set-notice",
      text: next ? t("Archived — sinks to the bottom of the list") : "Unarchived",
    });
  } catch (err: unknown) {
    ctx.dispatch({
      type: "set-notice",
      text: `Archive failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }
  ctx.setSelectOverlay(null);
  await refresh();
}

async function renameSessionFromPicker(ctx: PickerRuntime, id: string, text: string, refresh: () => Promise<void>): Promise<void> {
  try {
    if (ctx.controller.kind === "remote") await ctx.controller.renameSession(id, text.trim());
    else if (ctx.controller.kind === "core") {
      // Renaming the session you are in goes through the live
      // handle so its in-memory title stays coherent.
      const live = ctx.session as unknown as {
        meta?: { setTitle?: (t: string) => Promise<void> };
      };
      if (id === ctx.session.id && live.meta?.setTitle) await live.meta.setTitle(text.trim());
      else await ctx.controller.core.renameSession(id, text.trim());
    } else {
      ctx.dispatch({
        type: "set-notice",
        text: "Rename is not available in mock mode",
      });
      return;
    }
    ctx.dispatch({
      type: "set-notice",
      text: text.trim() ? `Renamed to "${text.trim()}"` : t("Name cleared — the derived title shows again"),
    });
  } catch (err: unknown) {
    ctx.dispatch({
      type: "set-notice",
      text: `Rename failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }
  await refresh();
}

function openRenameSessionOverlay(ss: RichSessionSummary[], ctx: PickerRuntime, id: string, refresh: () => Promise<void>): void {
  const row = ss.find((x) => x.id === id);
  const currentTitle = row?.title || "";
  // The picker and the text prompt share one overlay slot: close
  // the picker for the duration of the input, then reopen it
  // refreshed with the new title.
  ctx.setSelectOverlay(null);
  ctx.setTextOverlay({
    title: `Rename session — ${currentTitle || id.slice(0, 12)}`,
    placeholder: "new name — submit empty to clear…",
    initialValue: currentTitle || undefined,
    allowEmptySubmit: true,
    onSubmit: (text) => {
      ctx.setTextOverlay(null);
      void renameSessionFromPicker(ctx, id, text, refresh);
    },
    onCancel: () => {
      ctx.setTextOverlay(null);
      void refresh();
    },
  });
}

async function deleteSessionFromPicker(ctx: PickerRuntime, id: string, refresh: () => Promise<void>): Promise<void> {
  try {
    if (ctx.controller.kind === "remote") await ctx.controller.deleteSession(id);
    else if (ctx.controller.kind === "core") await ctx.controller.core.deleteSession(id);
    else {
      ctx.dispatch({
        type: "set-notice",
        text: "Delete is not available in mock mode",
      });
      return;
    }
    ctx.dispatch({ type: "set-notice", text: "Session deleted" });
  } catch (err: unknown) {
    ctx.dispatch({
      type: "set-notice",
      text: `Delete failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    return;
  }
  ctx.setSelectOverlay(null);
  await refresh();
}

function runDeleteSessionAction(ss: RichSessionSummary[], ctx: PickerRuntime, id: string, refresh: () => Promise<void>): void {
  // Two-stage confirm bound to the entry value: the first ^D arms
  // that exact row, and only a second ^D on the same row deletes —
  // moving the cursor in between re-arms instead of misfiring.
  if (ctx.deleteArmRef.current !== id) {
    ctx.deleteArmRef.current = id;
    const row = ss.find((x) => x.id === id);
    ctx.dispatch({
      type: "set-notice",
      text: `Press ctrl+d again to permanently delete "${row?.title || id.slice(0, 12)}"`,
    });
    return;
  }
  ctx.deleteArmRef.current = null;
  if (id === ctx.session.id) {
    ctx.dispatch({
      type: "set-notice",
      text: "Cannot delete the session you are in — resume another first",
    });
    return;
  }
  void deleteSessionFromPicker(ctx, id, refresh);
}

function buildResumeOverlay(params: {
  ctx: PickerRuntime;
  ss: RichSessionSummary[];
  ordered: RichSessionSummary[];
  search: PickerSearchState;
  resumeSessionById: (id: string) => Promise<void>;
  refresh: () => Promise<void>;
}): void {
  const { ctx, ss, ordered, search, resumeSessionById, refresh } = params;
  const targets = ordered.map((s) => ({
    ...s,
    title: s.title || s.id.slice(0, 12),
    cwd: s.cwd ?? "",
    corpus: search.corpus.get(s.id) ?? "",
  }));
  const filtered = filterSessions(targets, search.query);
  // Tree grouping applies only to the unfiltered view: fork children
  // nest under parents ordered by subtree activity. A typed query
  // flattens everything into score order — filtering inside a tree
  // would hide the very context that makes a hit meaningful. And when
  // no session carries lineage at all the flat same-cwd ordering rules
  // unchanged.
  const querying = search.query.trim().length > 0;
  let displayRows = filtered.sessions;
  const prefixById = new Map<string, string>();
  if (!querying && hasAnyLineage(ordered)) {
    const treeRows = flattenSessionTree(ordered);
    displayRows = treeRows.map((r) => r.item as (typeof filtered.sessions)[number]);
    for (const r of treeRows) prefixById.set(r.item.id, r.prefix);
  }
  ctx.setSelectOverlay({
    title: "/resume",
    current: ctx.session.id,
    emptyText: filtered.error ? `regex error: ${filtered.error}` : search.query ? `(no sessions matching "${search.query}")` : t("(no saved sessions)"),
    search: {
      query: search.query,
      placeholder: 'filter — "phrase" exact · re:regex…',
      onQuery: (q) => {
        search.query = q;
        buildResumeOverlay(params);
      },
    },
    options: displayRows.map((s) => ({
      value: s.id,
      label: (prefixById.get(s.id) ?? "") + (s.title || s.id.slice(0, 12)) + (s.pinned ? " [pinned]" : ""),
      description: [
        s.id.slice(0, 8),
        s.archived ? "[archived]" : "",
        s.cwd && s.cwd !== "(unknown)" ? shortPath(s.cwd) : "?",
        s.model ?? "",
        new Date(s.updatedAt).toLocaleString(),
      ]
        .filter(Boolean)
        .join(" · "),
    })),
    actions: [
      {
        // ctrl+p/n are the menu's emacs-style navigation — pin takes the
        // next free keystroke rather than shadowing cursor movement.
        input: "o",
        ctrl: true,
        hint: "^O pin",
        run: (id) => {
          void pinSessionFromPicker(ss, ctx, id, refresh);
        },
      },
      {
        input: "a",
        ctrl: true,
        hint: "^A archive",
        run: (id) => {
          void archiveSessionFromPicker(ss, ctx, id, refresh);
        },
      },
      {
        input: "r",
        ctrl: true,
        hint: "^R rename",
        run: (id) => {
          openRenameSessionOverlay(ss, ctx, id, refresh);
        },
      },
      {
        input: "d",
        ctrl: true,
        hint: "^D delete",
        run: (id) => {
          runDeleteSessionAction(ss, ctx, id, refresh);
        },
      },
    ],
    onPick: (id) => {
      ctx.setSelectOverlay(null);
      void resumeSessionById(id);
    },
  });
}

async function openSessionPickerImpl(
  ctx: PickerRuntime,
  refresh: boolean,
  loadResumeSessions: () => Promise<RichSessionSummary[]>,
  resumeSessionById: (id: string) => Promise<void>,
): Promise<void> {
  const controller = ctx.controller;
  const dispatch = ctx.dispatch;
  const search = ctx.pickerSearchRef;
  try {
    const ss = await loadResumeSessions();
    dispatch({ type: "set-sessions", sessions: ss });
    if (ss.length === 0) {
      dispatch({
        type: "set-notice",
        text: "(no saved sessions in ~/.codepilot/sessions)",
      });
      return;
    }
    // Archived sessions sink to the bottom of the flat list — the picker
    // has no section headers, so ordering plus a marker approximates the
    // main-list/archive-section split.
    const ordered = [...ss.filter((s) => !s.archived), ...ss.filter((s) => s.archived)];
    const searchState = search.current;
    if (!refresh) {
      searchState.query = "";
      searchState.corpus = new Map();
    }
    // A generation token invalidates corpus loads still in flight from a
    // previous picker open.
    const generation = ++searchState.generation;

    const buildOverlay = (): void => {
      buildResumeOverlay({
        ctx,
        ss,
        ordered,
        search: searchState,
        resumeSessionById,
        refresh: () => openSessionPickerImpl(ctx, true, loadResumeSessions, resumeSessionById),
      });
    };
    buildOverlay();

    // Corpus loads progressively while the picker is already interactive:
    // titles/ids/cwds filter immediately, message text joins when the reads
    // finish. Remote sessions keep metadata-only filtering — transcripts
    // live server-side.
    if (controller.kind === "core") {
      void (async () => {
        const corpus = new Map<string, string>();
        await Promise.all(
          ss.map(async (s) => {
            try {
              const text = await controller.core.readSessionSearchCorpus(s.id);
              if (text) corpus.set(s.id, text);
            } catch {
              /* a session being compacted or deleted mid-read contributes no corpus */
            }
          }),
        );
        if (search.current.generation !== generation) return;
        search.current.corpus = corpus;
        // The corpus only affects results once a query is typed; rebuilding
        // unprompted would just flicker the list.
        if (search.current.query) buildOverlay();
      })();
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const friendly = /transport closed|peer disconnected|peer closed/i.test(msg)
      ? t("Lost the connection to the shared server — reconnecting. Try /resume again in a moment.")
      : `Failed to list sessions: ${msg}`;
    ctx.dispatch({ type: "set-notice", text: friendly });
  }
}

async function openTreePickerImpl(ctx: PickerRuntime): Promise<void> {
  const { session, dispatch, setSelectOverlay, refreshTranscript } = ctx;
  // In-session branch navigator: the append-only log is a tree of events,
  // the leaf marks where the next prompt continues. Enter moves the leaf —
  // nothing is deleted; the abandoned continuation stays visible in the tree.
  try {
    const local = session as unknown as {
      getBranchTree?: () => {
        nodes: Map<
          string,
          {
            id: string;
            parentId?: string;
            index: number;
            event: import("@codepilot/core").Event;
          }
        >;
      };
      getLeafNodeId?: () => string | undefined;
      getBranchNodes?: () => Promise<{
        nodes: BranchNodeSummary[];
        leafId?: string;
      }>;
      branchFrom?: (nodeId: string) => Promise<unknown>;
    };
    let summaries: BranchNodeSummary[];
    let leafId: string | undefined;
    if (typeof local.getBranchTree === "function") {
      const tree = local.getBranchTree();
      summaries = [...tree.nodes.values()].map((n) => summarizeBranchEvent(n.event, n.id, n.parentId, n.index));
      leafId = typeof local.getLeafNodeId === "function" ? local.getLeafNodeId() : undefined;
    } else if (typeof local.getBranchNodes === "function") {
      const res = await local.getBranchNodes();
      summaries = res.nodes;
      leafId = res.leafId;
    } else {
      dispatch({
        type: "set-notice",
        text: "Branch navigation is unavailable in this session.",
      });
      return;
    }
    if (typeof local.branchFrom !== "function") {
      dispatch({
        type: "set-notice",
        text: "Branch navigation is unavailable in this session.",
      });
      return;
    }
    if (summaries.length === 0) {
      dispatch({
        type: "set-notice",
        text: "No history yet — the tree grows as the session proceeds.",
      });
      return;
    }

    // Descendant counts for the fold affordance, over the unfiltered graph.
    const childrenOf = new Map<string, string[]>();
    for (const s of summaries) {
      if (s.parentId === undefined) continue;
      const list = childrenOf.get(s.parentId) ?? [];
      list.push(s.id);
      childrenOf.set(s.parentId, list);
    }
    const descendantCount = (id: string): number => {
      let count = 0;
      const stack = [...(childrenOf.get(id) ?? [])];
      const seen = new Set<string>();
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (seen.has(cur)) continue;
        seen.add(cur);
        count += 1;
        stack.push(...(childrenOf.get(cur) ?? []));
      }
      return count;
    };

    const modes: BranchFilterMode[] = ["default", "no-tools", "user-only", "all"];
    let modeIndex = 0;
    let query = "";
    const folded = new Set<string>();
    const branchFrom = local.branchFrom.bind(session);

    const rebuild = (): void => {
      const rows = buildBranchRows(summaries, {
        leafId,
        mode: modes[modeIndex],
        query,
        foldedIds: folded,
      });
      const options = rows.map((r) => ({
        value: r.id,
        label: `${r.prefix}${r.label}${r.isLeaf ? " ●" : ""}${folded.has(r.id) ? `  [+${descendantCount(r.id)} hidden]` : ""}`,
        description: r.category + (r.onActivePath ? " · active path" : "") + (r.hasChildren && !folded.has(r.id) ? " · tab folds" : ""),
      }));
      setSelectOverlay({
        title: `/tree · ${modes[modeIndex]}`,
        ...(leafId !== undefined ? { current: leafId } : {}),
        emptyText: "(no matching entries)",
        options,
        search: {
          query,
          onQuery: (q) => {
            query = q;
            rebuild();
          },
        },
        actions: [
          {
            input: "f",
            ctrl: true,
            hint: "^F filter",
            run: () => {
              modeIndex = (modeIndex + 1) % modes.length;
              rebuild();
            },
          },
          {
            input: "\t",
            hint: "tab fold",
            run: (value) => {
              const row = rows.find((r) => r.id === value);
              if (!row?.hasChildren) return;
              if (folded.has(value)) folded.delete(value);
              else folded.add(value);
              rebuild();
            },
          },
        ],
        onPick: (nodeId) => {
          setSelectOverlay(null);
          void (async () => {
            try {
              await branchFrom(nodeId);
              refreshTranscript();
              const row = rows.find((r) => r.id === nodeId);
              dispatch({
                type: "set-notice",
                text: `Leaf moved — the next prompt branches off: ${row?.label ?? nodeId}`,
              });
            } catch (err: unknown) {
              dispatch({
                type: "set-notice",
                text: `Branch failed: ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          })();
        },
      });
    };
    rebuild();
  } catch (err: unknown) {
    dispatch({
      type: "set-notice",
      text: `Failed to load the branch tree: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

export function useSessionPicker(ctx: SessionPickerCtx): {
  loadResumeSessions: () => Promise<RichSessionSummary[]>;
  resumeSessionById: (id: string) => Promise<void>;
  openSessionPicker: (refresh?: boolean) => Promise<void>;
  openTreePicker: () => Promise<void>;
} {
  const {
    controller,
    session,
    setSession,
    dispatch,
    permissionBridge,
    questionBridge,
    goalBridge,
    permissionMode,
    setSelectOverlay,
    setTextOverlay,
    refreshTranscript,
  } = ctx;

  const deleteArmRef = React.useRef<string | null>(null);
  const pickerSearchRef = React.useRef<{
    query: string;
    corpus: Map<string, string>;
    generation: number;
  }>({ query: "", corpus: new Map(), generation: 0 });

  const runtime: PickerRuntime = {
    controller,
    session,
    setSession,
    dispatch,
    permissionBridge,
    questionBridge,
    goalBridge,
    permissionMode,
    setSelectOverlay,
    setTextOverlay,
    refreshTranscript,
    deleteArmRef,
    pickerSearchRef,
  };

  const loadResumeSessions = React.useCallback(async (): Promise<RichSessionSummary[]> => {
    return loadResumeSessionsImpl(controller);
  }, [controller]);

  /** Swap the live session for one loaded from disk (in-process /resume). */
  const resumeSessionById = React.useCallback(
    async (id: string) => {
      await resumeSessionByIdImpl(id, runtime);
    },
    // biome-ignore lint/correctness/useExhaustiveDependencies: runtime is the stable latest-closure carrier for this adapter
    [runtime],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: picker closes over latest controller and overlay setters
  const openSessionPicker = React.useCallback(
    async (refresh = false) => {
      await openSessionPickerImpl(runtime, refresh, loadResumeSessions, resumeSessionById);
    },
    [loadResumeSessions, resumeSessionById, session.id],
  );

  const openTreePicker = React.useCallback(async () => {
    await openTreePickerImpl(runtime);
    // biome-ignore lint/correctness/useExhaustiveDependencies: runtime is the stable latest-closure carrier for this adapter
  }, [runtime]);
  return {
    loadResumeSessions,
    resumeSessionById,
    openSessionPicker,
    openTreePicker,
  };
}

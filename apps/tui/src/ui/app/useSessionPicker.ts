// Session picker overlay logic extracted from App.tsx: the /resume session
// picker (search corpus, tree grouping, pin/archive/rename/delete actions),
// the /tree branch navigator, and the resume/load plumbing they share. One
// concept: picking and adopting sessions. Moved verbatim — useCallback
// dependency arrays are preserved exactly as they were, including any
// historical laxness, so closure semantics are unchanged by construction.

import React from "react";
import { resumeNoticeCopy } from "@codepilot/ui-kit";
import {
  buildBranchRows,
  summarizeBranchEvent,
  type RichSessionSummary,
  reasoningEffortFromChoice,
  type SessionPublic,
  type PermissionMode,
  sameCwd,
} from "@codepilot/core";
import type { SelectAction, SelectMenuSearch, SelectOption } from "../SelectMenu.js";
import type { GoalBridge, PermissionBridge, QuestionBridge, SessionController } from "../controller.js";
import { filterSessions } from "../sessionSearch.js";
import { flattenSessionTree, hasAnyLineage } from "../sessionTree.js";
import { shortPath } from "../theme.js";
import { loadReasoningPref } from "../reasoningPref.js";
import type { TuiAction } from "../stateCore.js";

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
    permissionMode: statePermissionMode,
    setSelectOverlay,
    setTextOverlay,
    refreshTranscript,
  } = ctx;
  const state = { permissionMode: statePermissionMode };

  const deleteArmRef = React.useRef<string | null>(null);
  const pickerSearchRef = React.useRef<{
    query: string;
    corpus: Map<string, string>;
    generation: number;
  }>({ query: "", corpus: new Map(), generation: 0 });

  const loadResumeSessions = React.useCallback(async (): Promise<RichSessionSummary[]> => {
    if (controller.kind === "mock") {
      const ss = await controller.listSessions();
      return ss.map((s) => ({ ...s, messageCount: 0 }));
    }
    const all =
      controller.kind === "remote"
        ? await controller.listSessions()
        : await controller.core.listSessions(); // no cwd filter — read the whole sessions dir
    const here = controller.cwd;
    all.sort((a, b) => {
      const aHere = sameCwd(a.cwd, here) ? 0 : 1;
      const bHere = sameCwd(b.cwd, here) ? 0 : 1;
      if (aHere !== bHere) return aHere - bHere;
      return b.updatedAt - a.updatedAt;
    });
    return all;
  }, [controller]);

 /** Swap the live session for one loaded from disk (in-process /resume). */
  const resumeSessionById = React.useCallback(
    async (id: string) => {
      if (controller.kind === "mock") {
        dispatch({ type: "set-notice", text: "Resume is not available in mock mode." });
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
          const resumeCwd =
            meta?.cwd && meta.cwd !== "(unknown)" ? meta.cwd : controller.cwd;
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
            const { SessionLockedError } = await import("@codepilot/core");
            if (err instanceof SessionLockedError && err.owner.url) {
              const { RemoteSession } = await import("../../remoteSession.js");
              next = (await RemoteSession.connect({
                url: err.owner.url,
                token: err.owner.token,
                cwd: resumeCwd,
                sessionId: id,
                onPermissionRequest: (req) => permissionBridge.waitDecision(req),
                onAskUser: (req) => questionBridge.waitAnswers(req),
              })) as unknown as SessionPublic;
            } else if (err instanceof SessionLockedError) {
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
          reasoningEffort: reasoningEffortFromChoice(
            loadReasoningPref(next.models.getModel(), next.models.getProviderId()),
          ),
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
    },
    [controller, permissionBridge, questionBridge, session, state.permissionMode],
  );

  const openSessionPicker = React.useCallback(async (refresh = false) => {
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
      const search = pickerSearchRef.current;
      if (!refresh) {
        search.query = "";
        search.corpus = new Map();
      }
      // A generation token invalidates corpus loads still in flight from a
      // previous picker open.
      const generation = ++search.generation;

      const buildOverlay = (): void => {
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
        setSelectOverlay({
        title: "/resume",
        current: session.id,
        emptyText: filtered.error
          ? `regex error: ${filtered.error}`
          : search.query
            ? `(no sessions matching "${search.query}")`
            : "(no saved sessions)",
        search: {
          query: search.query,
          placeholder: 'filter — "phrase" exact · re:regex…',
          onQuery: (q) => {
            pickerSearchRef.current.query = q;
            buildOverlay();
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
              const row = ss.find((x) => x.id === id);
              const next = !row?.pinned;
              void (async () => {
                try {
                  if (controller.kind === "remote") await controller.setSessionPinned(id, next);
                  else if (controller.kind === "core") await controller.core.setSessionPinned(id, next);
                  else {
                    dispatch({ type: "set-notice", text: "Pin is not available in mock mode" });
                    return;
                  }
                  dispatch({
                    type: "set-notice",
                    text: next
                      ? "Pinned — this session is the workspace's pinned one (any previous pin cleared)"
                      : "Unpinned",
                  });
                } catch (err: unknown) {
                  dispatch({
                    type: "set-notice",
                    text: `Pin failed: ${err instanceof Error ? err.message : String(err)}`,
                  });
                  return;
                }
                setSelectOverlay(null);
                await openSessionPicker(true);
              })();
            },
          },
          {
            input: "a",
            ctrl: true,
            hint: "^A archive",
            run: (id) => {
              const row = ss.find((x) => x.id === id);
              const next = !row?.archived;
              void (async () => {
                try {
                  if (controller.kind === "remote") await controller.setSessionArchived(id, next);
                  else if (controller.kind === "core") await controller.core.setSessionArchived(id, next);
                  else {
                    dispatch({ type: "set-notice", text: "Archive is not available in mock mode" });
                    return;
                  }
                  dispatch({
                    type: "set-notice",
                    text: next ? "Archived — sinks to the bottom of the list" : "Unarchived",
                  });
                } catch (err: unknown) {
                  dispatch({
                    type: "set-notice",
                    text: `Archive failed: ${err instanceof Error ? err.message : String(err)}`,
                  });
                  return;
                }
                setSelectOverlay(null);
                await openSessionPicker(true);
              })();
            },
          },
          {
            input: "r",
            ctrl: true,
            hint: "^R rename",
            run: (id) => {
              const row = ss.find((x) => x.id === id);
              const currentTitle = row?.title || "";
              // The picker and the text prompt share one overlay slot: close
              // the picker for the duration of the input, then reopen it
              // refreshed with the new title.
              setSelectOverlay(null);
              setTextOverlay({
                title: `Rename session — ${currentTitle || id.slice(0, 12)}`,
                placeholder: "new name — submit empty to clear…",
                initialValue: currentTitle || undefined,
                allowEmptySubmit: true,
                onSubmit: (text) => {
                  setTextOverlay(null);
                  void (async () => {
                    try {
                      if (controller.kind === "remote") await controller.renameSession(id, text.trim());
                      else if (controller.kind === "core") {
                        // Renaming the session you are in goes through the live
                        // handle so its in-memory title stays coherent.
                        const live = session as unknown as { meta?: { setTitle?: (t: string) => Promise<void> } };
                        if (id === session.id && live.meta?.setTitle) await live.meta.setTitle(text.trim());
                        else await controller.core.renameSession(id, text.trim());
                      } else {
                        dispatch({ type: "set-notice", text: "Rename is not available in mock mode" });
                        return;
                      }
                      dispatch({
                        type: "set-notice",
                        text: text.trim() ? `Renamed to "${text.trim()}"` : "Name cleared — the derived title shows again",
                      });
                    } catch (err: unknown) {
                      dispatch({
                        type: "set-notice",
                        text: `Rename failed: ${err instanceof Error ? err.message : String(err)}`,
                      });
                      return;
                    }
                    await openSessionPicker(true);
                  })();
                },
                onCancel: () => {
                  setTextOverlay(null);
                  void openSessionPicker(true);
                },
              });
            },
          },
          {
            input: "d",
            ctrl: true,
            hint: "^D delete",
            run: (id) => {
              // Two-stage confirm bound to the entry value: the first ^D arms
              // that exact row, and only a second ^D on the same row deletes —
              // moving the cursor in between re-arms instead of misfiring.
              if (deleteArmRef.current !== id) {
                deleteArmRef.current = id;
                const row = ss.find((x) => x.id === id);
                dispatch({
                  type: "set-notice",
                  text: `Press ctrl+d again to permanently delete "${row?.title || id.slice(0, 12)}"`,
                });
                return;
              }
              deleteArmRef.current = null;
              if (id === session.id) {
                dispatch({
                  type: "set-notice",
                  text: "Cannot delete the session you are in — resume another first",
                });
                return;
              }
              void (async () => {
                try {
                  if (controller.kind === "remote") await controller.deleteSession(id);
                  else if (controller.kind === "core") await controller.core.deleteSession(id);
                  else {
                    dispatch({ type: "set-notice", text: "Delete is not available in mock mode" });
                    return;
                  }
                  dispatch({ type: "set-notice", text: "Session deleted" });
                } catch (err: unknown) {
                  dispatch({
                    type: "set-notice",
                    text: `Delete failed: ${err instanceof Error ? err.message : String(err)}`,
                  });
                  return;
                }
                setSelectOverlay(null);
                await openSessionPicker(true);
              })();
            },
          },
        ],
        onPick: (id) => {
          setSelectOverlay(null);
          void resumeSessionById(id);
        },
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
          if (pickerSearchRef.current.generation !== generation) return;
          pickerSearchRef.current.corpus = corpus;
          // The corpus only affects results once a query is typed; rebuilding
          // unprompted would just flicker the list.
          if (pickerSearchRef.current.query) buildOverlay();
        })();
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const friendly = /transport closed|peer disconnected|peer closed/i.test(msg)
        ? "Lost the connection to the shared server — reconnecting. Try /resume again in a moment."
        : `Failed to list sessions: ${msg}`;
      dispatch({ type: "set-notice", text: friendly });
    }
  }, [loadResumeSessions, resumeSessionById, session.id]);

  const openTreePicker = React.useCallback(async () => {
    // In-session branch navigator: the append-only log is a tree of events,
    // the leaf marks where the next prompt continues. Enter moves the leaf —
    // nothing is deleted; the abandoned continuation stays visible in the tree.
    try {
      const local = session as unknown as {
        getBranchTree?: () => { nodes: Map<string, { id: string; parentId?: string; index: number; event: import("@codepilot/core").Event }> };
        getLeafNodeId?: () => string | undefined;
        getBranchNodes?: () => Promise<{ nodes: import("@codepilot/core").BranchNodeSummary[]; leafId?: string }>;
        branchFrom?: (nodeId: string) => Promise<unknown>;
      };
      let summaries: import("@codepilot/core").BranchNodeSummary[];
      let leafId: string | undefined;
      if (typeof local.getBranchTree === "function") {
        const tree = local.getBranchTree();
        summaries = [...tree.nodes.values()].map((n) =>
          summarizeBranchEvent(n.event, n.id, n.parentId, n.index),
        );
        leafId = typeof local.getLeafNodeId === "function" ? local.getLeafNodeId() : undefined;
      } else if (typeof local.getBranchNodes === "function") {
        const res = await local.getBranchNodes();
        summaries = res.nodes;
        leafId = res.leafId;
      } else {
        dispatch({ type: "set-notice", text: "Branch navigation is unavailable in this session." });
        return;
      }
      if (typeof local.branchFrom !== "function") {
        dispatch({ type: "set-notice", text: "Branch navigation is unavailable in this session." });
        return;
      }
      if (summaries.length === 0) {
        dispatch({ type: "set-notice", text: "No history yet — the tree grows as the session proceeds." });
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

      const modes: import("@codepilot/core").BranchFilterMode[] = ["default", "no-tools", "user-only", "all"];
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
          label:
            `${r.prefix}${r.label}` +
            (r.isLeaf ? " ●" : "") +
            (folded.has(r.id) ? `  [+${descendantCount(r.id)} hidden]` : ""),
          description:
            r.category +
            (r.onActivePath ? " · active path" : "") +
            (r.hasChildren && !folded.has(r.id) ? " · tab folds" : ""),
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
  }, [session, refreshTranscript]);
  return { loadResumeSessions, resumeSessionById, openSessionPicker, openTreePicker };
}

/**
 * Undo/redo/rewind/branch/diff history commands. Split from commandHandlers.ts.
 */

import { t } from "../../i18n.js";
import type { CommandResult } from "../commands.js";
import { parseGitDiff } from "../diffParse.js";
import { resolveBookmarks, resolveBranchRows } from "./branchList.js";
import { pathsMatch, turnTouchedPaths } from "./handlersShared.js";
import type { SlashCommandHost, SlashCommandOutcome } from "./slashTypes.js";

export async function handleUndo(_result: Extract<CommandResult, { kind: "undo" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  try {
    if (typeof host.session.history.undo !== "function") {
      host.dispatch({
        type: "set-notice",
        text: "Undo is only available for local sessions.",
      });
      return { kind: "done" };
    }
    const r = await host.session.history.undo();
    host.dispatch({
      type: "set-notice",
      text: `Undid ${r.label}: restored ${r.restored.length}, deleted ${r.deleted.length}. (MCP/remote side effects are not undone.)`,
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: err instanceof Error ? err.message : String(err),
    });
  }
  return { kind: "done" };
}

export async function handleRedo(_result: Extract<CommandResult, { kind: "redo" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  try {
    if (typeof host.session.history.redo !== "function") {
      host.dispatch({
        type: "set-notice",
        text: "Redo is only available for local sessions.",
      });
      return { kind: "done" };
    }
    const r = await host.session.history.redo();
    host.dispatch({
      type: "set-notice",
      text: `Redid ${r.label}: restored ${r.restored.length}, deleted ${r.deleted.length}. (MCP/remote side effects are not replayed.)`,
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: err instanceof Error ? err.message : String(err),
    });
  }
  return { kind: "done" };
}

export async function handleRewind(result: Extract<CommandResult, { kind: "rewind" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  try {
    if (typeof host.session.history.rewindConversation !== "function") {
      host.dispatch({
        type: "set-notice",
        text: "Rewind is only available for local sessions.",
      });
      return { kind: "done" };
    }
    const performRewind = async (messageId: string): Promise<void> => {
      const r = await host.session.history.rewindConversation!(messageId, {
        files: result.files,
      });
      host.dispatch({ type: "clear" });
      host.setHistoryEpoch((n) => n + 1);
      const files = result.files ? ` Files: restored ${r.restored.length}, deleted ${r.deleted.length}.` : "";
      host.dispatch({
        type: "set-notice",
        text: `Rewound ${r.turns} prompt(s) to "${r.text.slice(0, 60)}".${files}`,
      });
      // The point of rewinding is usually to rephrase the prompt
      // that went wrong — seed it back into the composer.
      if (r.text.trim() !== "") host.dispatch({ type: "set-input", value: r.text });
    };
    const targets = await host.session.history.rewindTargets();
    // count 0 = bare /rewind: the user remembers *which prompt* went
    // wrong, not how many back it was — show the checkpoint picker.
    if (result.count === 0) {
      if (targets.length === 0) {
        host.dispatch({ type: "set-notice", text: "Nothing to rewind." });
        return { kind: "done" };
      }
      const recent = targets.slice(-20);
      host.setSelectOverlay({
        title: result.files ? t("Rewind to before which prompt? (code + messages)") : t("Rewind to before which prompt? (messages only)"),
        emptyText: "Nothing to rewind.",
        options: recent
          .map((t, i) => {
            const back = targets.length - (targets.length - recent.length) - i;
            const when = t.ts
              ? new Date(t.ts).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                })
              : "";
            return {
              value: t.messageId,
              label: `${back}. ${t.text.replace(/\s+/g, " ").trim().slice(0, 70)}`,
              description: when,
            };
          })
          .reverse(),
        onPick: (messageId) => {
          void performRewind(messageId).catch((err: unknown) => {
            host.dispatch({
              type: "set-notice",
              text: err instanceof Error ? err.message : String(err),
            });
          });
        },
      });
      return { kind: "done" };
    }
    const target = targets[targets.length - result.count];
    if (!target) {
      host.dispatch({ type: "set-notice", text: "Nothing to rewind." });
      return { kind: "done" };
    }
    await performRewind(target.messageId);
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: err instanceof Error ? err.message : String(err),
    });
  }
  return { kind: "done" };
}

export async function handleBranch(result: Extract<CommandResult, { kind: "branch" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  const s = host.session as unknown as {
    history?: { branchFrom?: (nodeId: string) => Promise<void> };
  };
  if (typeof s.history?.branchFrom !== "function") {
    host.dispatch({
      type: "set-notice",
      text: "In-file branching is not available on this session.",
    });
    return { kind: "done" };
  }
  const listing = await resolveBranchRows(host.session);
  if (listing === null) {
    host.dispatch({
      type: "set-notice",
      text: "In-file branching is not available on this session.",
    });
    return { kind: "done" };
  }
  const rows = listing.rows;
  const render = (r: { text: string; label?: string }, n: number): string => `${n}.${r.label ? ` [${r.label}]` : ""} ${r.text}`;
  if (result.index === undefined) {
    host.dispatch({
      type: "set-notice",
      text: `${rows.map((r, i) => render(r, i + 1)).join("\n")}\nUse /branch <n> to move the leaf to that node.`,
    });
    return { kind: "done" };
  }
  const target = rows[result.index - 1];
  if (!target) {
    host.dispatch({ type: "set-notice", text: "No such branch node." });
    return { kind: "done" };
  }
  try {
    await s.history.branchFrom(target.id);
    host.refreshTranscript();
    host.dispatch({
      type: "set-notice",
      text: `Leaf moved to ${target.text}.`,
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Branch failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleLabel(result: Extract<CommandResult, { kind: "label" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  const s = host.session as unknown as {
    meta?: { setLabel?: (nodeId: string, label?: string) => Promise<void> };
  };
  if (typeof s.meta?.setLabel !== "function") {
    host.dispatch({
      type: "set-notice",
      text: "Labels are not available on this session.",
    });
    return { kind: "done" };
  }
  // Bare form: list every bookmarked node.
  if (result.index === undefined && result.text === undefined) {
    const marks = await resolveBookmarks(host.session);
    if (marks === null) {
      host.dispatch({
        type: "set-notice",
        text: "Labels are not available on this session.",
      });
      return { kind: "done" };
    }
    host.dispatch({
      type: "set-notice",
      text:
        marks.length === 0
          ? t("No bookmarks. Use /label <text> to bookmark here, or /label <n> <text> for a recent node.")
          : marks.map((m) => `• ${m.label}`).join("\n"),
    });
    return { kind: "done" };
  }
  const listing = await resolveBranchRows(host.session);
  if (listing === null) {
    host.dispatch({
      type: "set-notice",
      text: "Labels are not available on this session.",
    });
    return { kind: "done" };
  }
  // Numeric form targets the same recent-node numbering /branch shows.
  let nodeId: string | undefined;
  if (result.index !== undefined) {
    nodeId = listing.rows[result.index - 1]?.id;
    if (!nodeId) {
      host.dispatch({ type: "set-notice", text: "No such branch node." });
      return { kind: "done" };
    }
  } else {
    nodeId = listing.leafId;
    if (!nodeId) {
      host.dispatch({
        type: "set-notice",
        text: "No current leaf to bookmark.",
      });
      return { kind: "done" };
    }
  }
  try {
    await s.meta?.setLabel?.(nodeId, result.text);
    host.dispatch({
      type: "set-notice",
      text: result.text ? `Bookmarked: ${result.text}` : t("Bookmark cleared."),
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `Label failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

export async function handleShowDiff(result: Extract<CommandResult, { kind: "show-diff" }>, host: SlashCommandHost): Promise<SlashCommandOutcome> {
  // The session prop is typed as core Session but is a RemoteSession
  // at runtime; git RPCs live on the remote wrapper.
  const git = host.session as unknown as {
    gitDiff?: (cwd?: string, path?: string, staged?: boolean) => Promise<{ diff: string; truncated?: boolean }>;
    gitStatus?: (cwd?: string) => Promise<{ branch: string; files: { path: string; status: string }[] }>;
  };
  if (typeof git.gitDiff !== "function") {
    host.dispatch({
      type: "set-notice",
      text: "Git diff is unavailable in this session.",
    });
    return { kind: "done" };
  }
  try {
    const [diffRes, status] = await Promise.all([
      git.gitDiff(host.cwd, undefined, result.staged === true),
      typeof git.gitStatus === "function" ? git.gitStatus(host.cwd).catch(() => undefined) : Promise.resolve(undefined),
    ]);
    let sections = parseGitDiff(diffRes.diff);
    // --turn: filter to the files this turn's edit/write tools
    // touched (everything after the last user message row). The
    // transcript is the source of truth — no core round-trip.
    if (result.turn === true) {
      const touched = turnTouchedPaths(host.state.rows);
      sections = sections.filter((s) => touched.some((t) => pathsMatch(t, s.path)));
      if (sections.length === 0) {
        host.dispatch({
          type: "set-notice",
          text: "No uncommitted changes in files this turn touched.",
        });
        return { kind: "done" };
      }
    }
    if (sections.length === 0) {
      host.dispatch({
        type: "set-notice",
        text: result.staged === true ? t("No staged changes.") : t("No uncommitted changes in the working tree."),
      });
      return { kind: "done" };
    }
    host.setDiffViewer({
      sections,
      ...(status?.branch !== undefined ? { branch: status.branch } : {}),
      ...(result.path !== undefined ? { initialPath: result.path } : {}),
    });
  } catch (err: unknown) {
    host.dispatch({
      type: "set-notice",
      text: `git diff unavailable: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  return { kind: "done" };
}

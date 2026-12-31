// Git controls embedded in the workspace panel: branch switch/create, stage,
// commit (with AI-generated message), push/pull/fetch. Respects .gitignore
// because every action shells out to the real `git` in the workspace.

import { useCallback, useEffect, useState } from "react";
import { t } from "../i18n.js";
import type { CodepilotClient } from "../protocol/client.js";
import { describeError } from "../protocol/client.js";
import { type GitBranch, GitBranchMenu, GitCommitBox, GitPanelHeader } from "./GitPanelParts.js";

type GitFile = {
  path: string;
  index: string;
  worktree: string;
  status: string;
};

export function GitPanel({
  client,
  cwd,
  sessionId,
  onClose,
  onChanged,
  onHandoff,
}: {
  client: CodepilotClient;
  cwd: string;
  /** Active chat session, so AI commit messages reuse its reachable model. */
  sessionId?: string;
  onClose(): void;
  /** Called after any mutating action so the file tree / status can refresh. */
  onChanged?(): void;
  /** Hand a review/PR workflow prompt to the active or a fresh chat session. */
  onHandoff?: ((prompt: string) => void) | undefined;
}): React.ReactElement {
  const [branches, setBranches] = useState<GitBranch[]>([]);
  const [tags, setTags] = useState<string[]>([]);
  const [current, setCurrent] = useState("");
  const [files, setFiles] = useState<GitFile[]>([]);
  const [notRepo, setNotRepo] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [newBranch, setNewBranch] = useState("");
  const [branchQuery, setBranchQuery] = useState("");
  const [showBranches, setShowBranches] = useState(false);
  const [creatingBranch, setCreatingBranch] = useState(false);

  const staged = files.filter((f) => f.index !== " " && f.index !== "?");
  const unstaged = files.filter((f) => f.index === " " || f.index === "?");

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const status = await client.gitStatus(cwd);
      // Drop bare directory entries (untracked dirs end with "/"); we show
      // files only, since committing an empty folder is pointless.
      setFiles(status.files.filter((f) => !f.path.endsWith("/")));
      setNotRepo(false);
      try {
        const b = await client.gitBranches(cwd);
        setBranches(b.branches);
        setTags(b.tags ?? []);
        setCurrent(b.detached ? status.branch : b.current);
      } catch {
        setCurrent(status.branch);
      }
    } catch (err) {
      const msg = describeError(err);
      // "not a git repository" → offer init.
      if (/not a git repository/i.test(msg)) {
        setNotRepo(true);
        setFiles([]);
        setBranches([]);
      } else {
        setError(msg);
      }
    }
  }, [client, cwd]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const run = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await refresh();
      onChanged?.();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  const genMessage = async (): Promise<void> => {
    setBusy("genmsg");
    setError(null);
    try {
      const r = await client.gitCommitMessage(cwd, sessionId);
      setMessage(r.message);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(null);
    }
  };

  const createBranch = (name: string): void => {
    void run("checkout", async () => {
      await client.gitCheckout(name, true, cwd);
      setNewBranch("");
      setCreatingBranch(false);
      setShowBranches(false);
    });
  };

  const checkout = (name: string): void => {
    void run("checkout", async () => {
      await client.gitCheckout(name, false, cwd);
      setShowBranches(false);
      setBranchQuery("");
    });
  };

  return (
    <aside className="flex w-[26rem] min-w-[20rem] shrink-0 flex-col border-l border-[var(--color-edge-subtle)] bg-[var(--color-surface)]">
      <GitPanelHeader
        current={current}
        busy={busy}
        notRepo={notRepo}
        onToggleBranches={() => setShowBranches((v) => !v)}
        onFetch={() => void run("fetch", () => client.gitFetch(cwd))}
        onClose={onClose}
      />

      {error && <div className="mx-3 mt-2 shrink-0 rounded-sm bg-[var(--color-remove-dim)] px-2 py-1 text-[11px] text-[var(--color-remove)]">{error}</div>}
      {notice && <div className="mx-3 mt-2 shrink-0 rounded-sm bg-[var(--color-add-dim)] px-2 py-1 text-[11px] text-[var(--color-add)]">{notice}</div>}

      {notRepo ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <div className="text-[13px] text-[var(--color-ink-dim)]">{t("This folder is not a Git repository.")}</div>
          <button type="button" className="cp-btn" disabled={busy === "init"} onClick={() => void run("init", () => client.gitInit(cwd))}>
            {busy === "init" ? `${t("Initializing")}…` : t("Initialize repository")}
          </button>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          {showBranches && (
            <GitBranchMenu
              branches={branches}
              tags={tags}
              busy={!!busy}
              creatingBranch={creatingBranch}
              newBranch={newBranch}
              branchQuery={branchQuery}
              onCreatingBranchChange={setCreatingBranch}
              onNewBranchChange={setNewBranch}
              onBranchQueryChange={setBranchQuery}
              onCreateBranch={createBranch}
              onCheckout={checkout}
            />
          )}

          <GitFileGroup
            title={t("Staged")}
            files={staged}
            empty={t("Nothing staged")}
            actionLabel={t("Unstage")}
            onAction={(p) => void run("unstage", () => client.gitUnstage(p ? [p] : undefined, cwd))}
            busy={!!busy}
          />
          <GitFileGroup
            title={t("Changes")}
            files={unstaged}
            empty={t("No changes")}
            actionLabel={t("Stage")}
            onAction={(p) => void run("stage", () => client.gitStage(p ? [p] : undefined, cwd))}
            busy={!!busy}
            onStageAll={unstaged.length > 0 ? () => void run("stage", () => client.gitStage(undefined, cwd)) : undefined}
          />

          <GitCommitBox
            message={message}
            busy={busy}
            stagedCount={staged.length}
            onMessageChange={setMessage}
            onGenerate={() => void genMessage()}
            onCommit={() =>
              void run("commit", async () => {
                await client.gitCommit(message.trim(), false, cwd);
                setMessage("");
                setNotice(t("Committed."));
              })
            }
            onPull={() => void run("pull", () => client.gitPull({ cwd }))}
            onPush={() => void run("push", () => client.gitPush({ cwd }))}
            onReview={
              onHandoff
                ? () =>
                    onHandoff(
                      t(
                        "Ask agent to review the current changes for bugs and risks. Report concrete findings with file and line references; do not modify files.",
                      ),
                    )
                : undefined
            }
            onCreatePr={
              onHandoff
                ? () =>
                    onHandoff(
                      t(
                        "Create a pull request for the current branch: stage and commit remaining changes if appropriate, push the branch, and use `gh pr create --fill`. Report the PR URL.",
                      ),
                    )
                : undefined
            }
          />
        </div>
      )}
    </aside>
  );
}

function GitFileGroup({
  title,
  files,
  empty,
  actionLabel,
  onAction,
  onStageAll,
  busy,
}: {
  title: string;
  files: GitFile[];
  empty: string;
  actionLabel: string;
  onAction(path?: string): void;
  onStageAll?(): void;
  busy: boolean;
}): React.ReactElement {
  return (
    <div className="border-b border-[var(--color-edge-subtle)] p-2">
      <div className="mb-1 flex items-center">
        <span className="cp-eyebrow">{title}</span>
        <span className="ml-1.5 font-mono text-[11px] text-[var(--color-ink-faint)]">{files.length}</span>
        {onStageAll && (
          <button
            type="button"
            className="ml-auto text-[11px] text-[var(--color-ink-dim)] hover:underline disabled:opacity-50"
            disabled={busy}
            onClick={onStageAll}
          >
            {actionLabel} {t("all")}
          </button>
        )}
      </div>
      {files.length === 0 ? (
        <div className="px-1 py-1 text-[11px] text-[var(--color-ink-faint)]">{empty}</div>
      ) : (
        <ul className="space-y-0.5">
          {files.map((f) => (
            <li key={f.path} className="group flex items-center gap-1.5">
              <span className={`shrink-0 rounded-sm px-1 font-mono text-[11px] ${gitTone(f.status)}`}>{gitLabel(f)}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--color-ink-dim)]" title={f.path}>
                {f.path}
              </span>
              <button
                type="button"
                className="shrink-0 text-[11px] text-[var(--color-ink-dim)] opacity-0 hover:underline group-hover:opacity-100 disabled:opacity-50"
                disabled={busy}
                onClick={() => onAction(f.path)}
              >
                {actionLabel}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function gitTone(status: string): string {
  const s = status.trim();
  if (s.includes("?")) return "bg-[var(--color-add-dim)] text-[var(--color-add)]";
  if (s.includes("D")) return "bg-[var(--color-remove-dim)] text-[var(--color-remove)]";
  if (s.includes("A")) return "bg-[var(--color-add-dim)] text-[var(--color-add)]";
  return "bg-[var(--color-warn-dim)] text-[var(--color-warn)]";
}

/** Friendly single-letter label for a git status pair ("??" → "N" for new). */
function gitLabel(f: GitFile): string {
  const s = f.status.trim();
  if (s === "??") return "N"; // untracked / new
  const code = (f.index !== " " && f.index !== "?" ? f.index : f.worktree).trim();
  switch (code) {
    case "A":
      return "A"; // added
    case "M":
      return "M"; // modified
    case "D":
      return "D"; // deleted
    case "R":
      return "R"; // renamed
    case "C":
      return "C"; // copied
    default:
      return code || "M";
  }
}

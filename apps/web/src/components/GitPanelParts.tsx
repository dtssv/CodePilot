import { t } from "../i18n.js";
import { GitIcon, PlusIcon, RefreshIcon, SpinnerIcon, XIcon } from "./Icons.js";

export type GitBranch = {
  name: string;
  current: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
};

export function GitPanelHeader({
  current,
  busy,
  notRepo,
  onToggleBranches,
  onFetch,
  onClose,
}: {
  current: string;
  busy: string | null;
  notRepo: boolean;
  onToggleBranches(): void;
  onFetch(): void;
  onClose(): void;
}): React.ReactElement {
  return (
    <div className="flex h-12 shrink-0 items-center gap-2 border-b border-[var(--color-edge-subtle)] px-3">
      <GitIcon className="h-4 w-4 text-[var(--color-ink-dim)]" />
      <span className="text-[13px] font-semibold text-[var(--color-ink)]">{t("Git")}</span>
      <button
        type="button"
        className="ml-1 flex items-center gap-1 rounded-sm px-1.5 py-0.5 font-mono text-[11px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)]"
        onClick={onToggleBranches}
        disabled={notRepo}
        title={t("Switch branch")}
      >
        {current || "—"}
      </button>
      <div className="ml-auto flex items-center gap-1">
        <button type="button" className="cp-icon-btn" title={t("Fetch")} disabled={!!busy || notRepo} onClick={onFetch}>
          {busy === "fetch" ? <SpinnerIcon className="h-4 w-4" /> : <RefreshIcon className="h-4 w-4" />}
        </button>
        <button type="button" className="cp-icon-btn" title={t("Close")} onClick={onClose}>
          <XIcon className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

export function GitBranchMenu({
  branches,
  tags,
  busy,
  creatingBranch,
  newBranch,
  branchQuery,
  onCreatingBranchChange,
  onNewBranchChange,
  onBranchQueryChange,
  onCreateBranch,
  onCheckout,
}: {
  branches: GitBranch[];
  tags: string[];
  busy: boolean;
  creatingBranch: boolean;
  newBranch: string;
  branchQuery: string;
  onCreatingBranchChange(creating: boolean): void;
  onNewBranchChange(value: string): void;
  onBranchQueryChange(value: string): void;
  onCreateBranch(name: string): void;
  onCheckout(name: string): void;
}): React.ReactElement {
  const q = branchQuery.trim().toLowerCase();
  const filtered = q ? branches.filter((b) => b.name.toLowerCase().includes(q)) : branches;
  // Default view shows the 5 most-recent branches (server sorts
  // by committerdate); searching widens to all matches.
  const shownBranches = q ? filtered : filtered.slice(0, 5);
  const matchedTags = q ? tags.filter((tg) => tg.toLowerCase().includes(q)) : tags;
  const shownTags = q ? matchedTags : matchedTags.slice(0, 5);

  return (
    <div className="border-b border-[var(--color-edge-subtle)] p-2">
      {/* New-branch action at the top: a button that reveals the input
          on click, instead of an always-present input box. */}
      {creatingBranch ? (
        <div className="mb-2 flex items-center gap-1.5">
          <input
            autoFocus
            className="cp-input min-w-0 flex-1 py-1 text-[12px]"
            placeholder={t("New branch name")}
            value={newBranch}
            onChange={(e) => onNewBranchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                onCreatingBranchChange(false);
                onNewBranchChange("");
              }
              if (e.key === "Enter" && newBranch.trim()) {
                onCreateBranch(newBranch.trim());
              }
            }}
          />
          <button type="button" className="cp-btn py-1 text-[11px]" disabled={!newBranch.trim() || busy} onClick={() => onCreateBranch(newBranch.trim())}>
            {t("Create")}
          </button>
          <button
            type="button"
            className="cp-btn-ghost py-1 text-[11px]"
            disabled={busy}
            onClick={() => {
              onCreatingBranchChange(false);
              onNewBranchChange("");
            }}
          >
            {t("Cancel")}
          </button>
        </div>
      ) : (
        <button
          type="button"
          className="mb-2 flex w-full items-center gap-1.5 rounded-sm px-2 py-1 text-left text-[12px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] hover:text-[var(--color-ink)]"
          disabled={busy}
          onClick={() => onCreatingBranchChange(true)}
        >
          <PlusIcon className="h-3.5 w-3.5" />
          {t("New branch")}
        </button>
      )}
      <input
        className="cp-input mb-1.5 w-full py-1 text-[12px]"
        placeholder={t("Search branches…")}
        value={branchQuery}
        onChange={(e) => onBranchQueryChange(e.target.value)}
      />
      <ul className="space-y-0.5">
        {shownBranches.length === 0 ? (
          <li className="px-2 py-1 text-[11px] text-[var(--color-ink-faint)]">{t("No matching branches")}</li>
        ) : (
          shownBranches.map((b) => (
            <li key={b.name}>
              <button
                type="button"
                className={`flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left font-mono text-[12px] ${
                  b.current ? "bg-[var(--color-surface-hover)] text-[var(--color-ink)]" : "text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)]"
                }`}
                disabled={b.current || busy}
                onClick={() => onCheckout(b.name)}
              >
                {b.current && <span className="shrink-0 text-[var(--color-ink-dim)]">✓</span>}
                <span className="min-w-0 flex-1 truncate">{b.name}</span>
                {b.current && <span className="shrink-0 rounded-sm bg-[var(--color-ink)] px-1 text-[11px] text-[var(--color-bg)]">{t("current")}</span>}
                {b.ahead ? <span className="shrink-0 text-[11px] text-[var(--color-add)]">↑{b.ahead}</span> : null}
                {b.behind ? <span className="shrink-0 text-[11px] text-[var(--color-warn)]">↓{b.behind}</span> : null}
              </button>
            </li>
          ))
        )}
      </ul>
      {/* Recent tags (newest first, top 5 unless searching). */}
      {shownTags.length > 0 && (
        <>
          <div className="cp-eyebrow mt-2 px-2 pb-1">{t("Tags")}</div>
          <ul className="space-y-0.5">
            {shownTags.map((tg) => (
              <li key={tg}>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left font-mono text-[12px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)]"
                  disabled={busy}
                  onClick={() => onCheckout(tg)}
                >
                  <span className="shrink-0 text-[11px] text-[var(--color-ink-faint)]">⌖</span>
                  <span className="min-w-0 flex-1 truncate">{tg}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

export function GitCommitBox({
  message,
  busy,
  stagedCount,
  onMessageChange,
  onGenerate,
  onCommit,
  onPull,
  onPush,
  onReview,
  onCreatePr,
}: {
  message: string;
  busy: string | null;
  stagedCount: number;
  onMessageChange(value: string): void;
  onGenerate(): void;
  onCommit(): void;
  onPull(): void;
  onPush(): void;
  onReview?: (() => void) | undefined;
  onCreatePr?: (() => void) | undefined;
}): React.ReactElement {
  return (
    <div className="border-t border-[var(--color-edge-subtle)] p-2">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="cp-eyebrow">{t("Commit message")}</span>
        <button
          type="button"
          className="flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
          disabled={busy === "genmsg"}
          onClick={onGenerate}
          title={t("Generate from staged diff")}
        >
          {busy === "genmsg" ? <SpinnerIcon className="h-3 w-3" /> : <GitIcon className="h-3 w-3" />}
          {t("Generate")}
        </button>
      </div>
      <textarea
        className="cp-input min-h-16 w-full text-[13px]"
        placeholder={t("Describe your changes…")}
        value={message}
        onChange={(e) => onMessageChange(e.target.value)}
      />
      <div className="mt-1.5 flex items-center gap-1.5">
        <button
          type="button"
          className="cp-btn flex-1 py-1.5 text-[12px]"
          disabled={!message.trim() || stagedCount === 0 || !!busy}
          onClick={onCommit}
          title={stagedCount === 0 ? t("Stage changes before committing") : undefined}
        >
          {busy === "commit" ? `${t("Committing")}…` : t("Commit")}
        </button>
      </div>
      <div className="mt-1.5 flex items-center gap-1.5">
        <button type="button" className="cp-btn-ghost flex-1 py-1.5 text-[12px]" disabled={!!busy} onClick={onPull}>
          {busy === "pull" ? `${t("Pulling")}…` : t("Pull")}
        </button>
        <button type="button" className="cp-btn-ghost flex-1 py-1.5 text-[12px]" disabled={!!busy} onClick={onPush}>
          {busy === "push" ? `${t("Pushing")}…` : t("Push")}
        </button>
      </div>
      {(onReview || onCreatePr) && (
        <div className="mt-1.5 flex items-center gap-1.5">
          {onReview && (
            <button type="button" className="cp-btn-ghost flex-1 py-1.5 text-[12px]" disabled={!!busy} onClick={onReview}>
              {t("Review changes")}
            </button>
          )}
          {onCreatePr && (
            <button type="button" className="cp-btn-ghost flex-1 py-1.5 text-[12px]" disabled={!!busy} onClick={onCreatePr}>
              {t("Create PR")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

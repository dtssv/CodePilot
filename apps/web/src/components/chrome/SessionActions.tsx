import { useState } from "react";

import { t } from "../../i18n.js";
import type { BranchNodeInfo } from "../../state/useCodepilot.js";
import { BranchIcon, ForkIcon, RedoIcon, RefreshIcon, UndoIcon, XIcon } from "../Icons.js";

export function SessionActions({
  canFork,
  canBranch,
  canRefresh,
  onFork,
  onBranchTree,
  onBranchTo,
  onRefresh,
  onUndo,
  onRedo,
}: {
  canFork: boolean;
  canBranch: boolean;
  canRefresh: boolean;
  onFork(): void;
  onBranchTree(): Promise<BranchNodeInfo[]>;
  onBranchTo(nodeId: string): Promise<void>;
  onRefresh(): void;
  /** File-edit history undo/redo — absent on surfaces without a live session. */
  onUndo?(): void;
  onRedo?(): void;
}): React.ReactElement {
  const [branchOpen, setBranchOpen] = useState(false);
  const [branchNodes, setBranchNodes] = useState<BranchNodeInfo[] | null>(null);
  const [branchError, setBranchError] = useState<string | undefined>();

  const openBranch = async (): Promise<void> => {
    setBranchOpen(true);
    setBranchNodes(null);
    setBranchError(undefined);
    try {
      setBranchNodes(await onBranchTree());
    } catch (err) {
      setBranchError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <>
      <button type="button" className="cp-icon-btn" onClick={onFork} disabled={!canFork} title={t("Fork from here")}>
        <ForkIcon />
      </button>
      <button
        type="button"
        className="cp-icon-btn"
        onClick={() => void openBranch()}
        disabled={!canBranch}
        title={t("Move branch leaf")}
      >
        <BranchIcon />
      </button>
      {onUndo ? (
        <button type="button" className="cp-icon-btn" onClick={onUndo} disabled={!canFork} title={t("Undo last file edit")}>
          <UndoIcon />
        </button>
      ) : null}
      {onRedo ? (
        <button type="button" className="cp-icon-btn" onClick={onRedo} disabled={!canFork} title={t("Redo file edit")}>
          <RedoIcon />
        </button>
      ) : null}
      <button type="button" className="cp-icon-btn" onClick={onRefresh} disabled={!canRefresh} title={t("Refresh")}>
        <RefreshIcon />
      </button>
      {branchOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setBranchOpen(false)}
        >
          <div
            className="flex max-h-[70vh] w-[min(640px,92vw)] flex-col overflow-hidden rounded-xl border border-[var(--color-edge)] bg-[var(--color-surface)] shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--color-edge-subtle)] px-4 py-3">
              <div className="text-[13px] font-semibold">{t("Move branch leaf")}</div>
              <button type="button" className="cp-icon-btn" onClick={() => setBranchOpen(false)} title={t("Close")}>
                <XIcon />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-2">
              {branchError && (
                <div className="px-2 py-2 text-[12px] text-[var(--color-danger,#e5484d)]">{branchError}</div>
              )}
              {!branchError && branchNodes === null && (
                <div className="px-2 py-2 text-[12px] text-[var(--color-ink-dim)]">{t("Loading…")}</div>
              )}
              {branchNodes?.map((node) => (
                <button
                  key={node.id}
                  type="button"
                  disabled={node.current}
                  onClick={() => {
                    void onBranchTo(node.id).then(() => setBranchOpen(false));
                  }}
                  className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] hover:bg-[var(--color-surface-hover)] disabled:opacity-50"
                >
                  <span className="w-12 shrink-0 tabular-nums text-[var(--color-ink-faint)]">
                    {node.index + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[var(--color-ink)]">{node.label}</span>
                    <span className="text-[11px] text-[var(--color-ink-faint)]">
                      {node.type}
                      {node.current ? ` · ${t("current")}` : ""}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
}

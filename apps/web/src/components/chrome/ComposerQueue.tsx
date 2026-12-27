// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
import { useEffect, useRef, useState } from "react";
import type { FollowUpItem } from "@codepilot/core";
import { t } from "../../i18n.js";
import { XIcon } from "../Icons.js";

export function PendingSteers({ items, trackAnchor }: { items: string[]; trackAnchor: boolean }): React.ReactElement {
  return (
    <div
      className={`flex flex-col gap-1.5 rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-2.5 py-2${trackAnchor ? " ml-[18px]" : ""}`}
      aria-label={t("Pending injections")}
    >
      <div className="px-0.5 text-[11px] font-medium uppercase tracking-wide text-[var(--color-ink-dim)]">
        {t("Will apply after the current step")} · {items.length}
      </div>
      {items.map((text, i) => (
        <div
          key={`steer-${i}-${text.slice(0, 24)}`}
          className="rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] px-2 py-1.5 text-[12px] leading-5 text-[var(--color-ink)]"
        >
          <span className="line-clamp-3 whitespace-pre-wrap break-words">{text}</span>
        </div>
      ))}
    </div>
  );
}

interface FollowUpQueueProps {
  items: FollowUpItem[];
  trackAnchor: boolean;
  sendingRef: React.MutableRefObject<boolean>;
  onRemoveFollowUp?: ((id: string) => void) | undefined;
  onUpdateFollowUp?: ((id: string, text: string) => void | Promise<void>) | undefined;
  onSendFollowUpNow?: ((id: string) => void | Promise<void>) | undefined;
}

export function FollowUpQueue({
  items,
  trackAnchor,
  sendingRef,
  onRemoveFollowUp,
  onUpdateFollowUp,
  onSendFollowUpNow,
}: FollowUpQueueProps): React.ReactElement {
  /** Which queued follow-up is being edited inline (null = none). */
  const [editingFollowUpId, setEditingFollowUpId] = useState<string | null>(null);
  const [editingFollowUpText, setEditingFollowUpText] = useState("");
  const editFollowUpRef = useRef<HTMLTextAreaElement>(null);

  // Drop inline-edit state if the item left the queue (send-now / remove / drain).
  useEffect(() => {
    if (!editingFollowUpId) return;
    if (!items.some((f) => f.id === editingFollowUpId)) {
      setEditingFollowUpId(null);
      setEditingFollowUpText("");
    }
  }, [items, editingFollowUpId]);

  const commitEdit = (id: string): void => {
    const next = editingFollowUpText.trim();
    if (!next || !onUpdateFollowUp) return;
    void Promise.resolve(onUpdateFollowUp(id, next)).then(() => {
      setEditingFollowUpId(null);
      setEditingFollowUpText("");
    });
  };

  const cancelEdit = (): void => {
    setEditingFollowUpId(null);
    setEditingFollowUpText("");
  };

  return (
    <div
      className={`flex flex-col gap-1.5 rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)]/80 px-2.5 py-2${trackAnchor ? " ml-[18px]" : ""}`}
      aria-label={t("Queued messages")}
    >
      <div className="px-0.5 text-[11px] font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">
        {t("Queued")} · {items.length}
      </div>
      {items.map((fu, i) => {
        const editing = editingFollowUpId === fu.id;
        return (
          <div key={fu.id} className="group flex items-start gap-1.5 rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface-raised)] px-2 py-1.5">
            <span className="mt-0.5 shrink-0 rounded-sm bg-[var(--color-surface-sunken)] px-1.5 text-[11px] tabular-nums text-[var(--color-ink-faint)]">
              {i + 1}
            </span>
            {editing ? (
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <textarea
                  ref={editFollowUpRef}
                  value={editingFollowUpText}
                  onChange={(e) => setEditingFollowUpText(e.target.value)}
                  rows={Math.min(6, Math.max(2, editingFollowUpText.split("\n").length))}
                  aria-label={t("Edit queued message")}
                  className="w-full resize-y rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface)] px-2 py-1.5 text-[12px] leading-5 text-[var(--color-ink)] outline-none focus:border-[var(--color-ink)]"
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      cancelEdit();
                      return;
                    }
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      commitEdit(fu.id);
                    }
                  }}
                />
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={!editingFollowUpText.trim() || !onUpdateFollowUp}
                    onClick={() => commitEdit(fu.id)}
                    className="rounded-sm bg-[var(--color-accent)] px-2 py-1 text-[11px] font-medium text-white disabled:opacity-40"
                  >
                    {t("Save")}
                  </button>
                  <button
                    type="button"
                    onClick={cancelEdit}
                    className="rounded-sm px-2 py-1 text-[11px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-sunken)] hover:text-[var(--color-ink)]"
                  >
                    {t("Cancel")}
                  </button>
                </div>
              </div>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => {
                    if (!onUpdateFollowUp) return;
                    setEditingFollowUpId(fu.id);
                    setEditingFollowUpText(fu.text);
                    queueMicrotask(() => editFollowUpRef.current?.focus());
                  }}
                  title={t("Edit queued message")}
                  className="min-w-0 flex-1 text-left text-[12px] leading-5 text-[var(--color-ink)] hover:text-[var(--color-ink-dim)]"
                >
                  <span className="line-clamp-3 whitespace-pre-wrap break-words">{fu.text}</span>
                </button>
                <div className="flex shrink-0 items-center gap-0.5 opacity-70 group-hover:opacity-100">
                  {onSendFollowUpNow && (
                    <button
                      type="button"
                      onClick={() => {
                        if (sendingRef.current) return;
                        sendingRef.current = true;
                        void Promise.resolve(onSendFollowUpNow(fu.id))
                          .catch(() => undefined)
                          .finally(() => {
                            sendingRef.current = false;
                          });
                      }}
                      title={t("Send now (inject into current run)")}
                      aria-label={t("Send now")}
                      className="rounded-sm px-1.5 py-1 text-[11px] text-[var(--color-ink-dim)] hover:bg-[var(--color-surface-sunken)] hover:text-[var(--color-ink)]"
                    >
                      {t("Send now")}
                    </button>
                  )}
                  {onRemoveFollowUp && (
                    <button
                      type="button"
                      aria-label={t("Remove from queue")}
                      onClick={() => onRemoveFollowUp(fu.id)}
                      className="rounded-sm p-1 hover:bg-[var(--color-edge)]"
                    >
                      <XIcon className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

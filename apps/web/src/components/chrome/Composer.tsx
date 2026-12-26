import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type { AgentMode, FollowUpItem, ImageAttachment, PromptFile } from "@codepilot/core";

import {
  filesFromList,
  imageDataUrl,
  isImageFile,
  readAttachment,
  splitAttachments,
  type PendingAttachment,
} from "../../state/attachments.js";
import {
  findMentionAtCaret,
  formatComposerRef,
  mergeRefsIntoPrompt,
  newComposerRef,
  composerRefLabel,
  type ComposerRef,
} from "../../state/composerRefs.js";
import { t } from "../../i18n.js";
import { loadSendKey, onClientPrefs, type SendKey } from "../../prefs.js";
import { browseStep, loadPromptHistory, rememberPrompt } from "../../state/promptHistory.js";
import { MentionMenu, mentionMenuHandleKey, detectTrigger, applyPick } from "../MentionMenu.js";
import { FileIcon, PlusIcon, SendIcon, StopIcon, XIcon } from "../Icons.js";
import { ImageLightbox, type PreviewImage } from "../ImageLightbox.js";
import { ModeSwitch } from "./ModeSwitch.js";
import { TrackGutter } from "../transcript/Track.js";

export interface ComposerProps {
  value: string;
  onChange(v: string): void;
  /** Structured file/selection refs shown as chips (atomic remove). */
  refs?: ComposerRef[];
  onRefsChange?(refs: ComposerRef[]): void;
  /** Resolves when the server accepted the prompt. Reject on failure so the
   * composer can restore the draft (avoids lost text + accidental double-send). */
  onSend(
    text: string,
    images?: ImageAttachment[],
    files?: PromptFile[],
    delivery?: "auto" | "queue" | "steer",
  ): void | Promise<void>;
  onStop(): void;
  busy: boolean;
  disabled?: boolean;
  placeholder?: string;
  mode?: AgentMode;
  modes?: AgentMode[];
  onMode?(m: AgentMode): void;
  size?: "md" | "lg";
  /** Tighten spacing for a narrow IDE sidebar (embedded layout). Reduces the
   * action-row gaps/padding and lets the mode switch compress so the model
   * picker keeps a usable minimum width at ~250px. */
  compact?: boolean;
  autoFocus?: boolean;
  /** Action-row trailing content (typically the model picker). */
  footer?: React.ReactNode;
  /** Optional usage / context row rendered below the action row. */
  statusBar?: React.ReactNode;
  followUps?: FollowUpItem[];
  onRemoveFollowUp?(id: string): void;
  /** In-place update of a queued follow-up (stays in the queue). */
  onUpdateFollowUp?(id: string, text: string): void | Promise<void>;
  /** Inject this queued item into the current run (steer; does not cancel). */
  onSendFollowUpNow?(id: string): void | Promise<void>;
 /** Injects waiting for the current step to finish. */
  pendingSteers?: string[];
  /** Server-backed `/` command + `@` mention completion. When present the
   * composer shows an autocomplete menu for the `/` and `@` triggers. */
  menuProvider?: import("../MentionMenu.js").MenuProvider;
  /** Terminate the transcript spine at the input. Queue rows stay above the
   * anchor so the corner mark lines up with the composer, not the queue. */
  trackAnchor?: boolean;
}

/** Prompt box. Enter sends, Shift+Enter is a newline, Esc stops a run.
 * Images and files can be pasted, dropped, or picked; `@path/to/img.png` in
 * the text is also attached server-side. */
export function Composer({
  value,
  onChange,
  refs: refsProp,
  onRefsChange,
  onSend,
  onStop,
  busy,
  disabled = false,
  placeholder,
  mode,
  modes = [],
  onMode,
  size = "md",
  compact = false,
  autoFocus = false,
  footer,
  statusBar,
  followUps = [],
  onRemoveFollowUp,
  onUpdateFollowUp,
  onSendFollowUpNow,
  pendingSteers = [],
  menuProvider,
  trackAnchor = false,
}: ComposerProps): React.ReactElement {
  const ref = useRef<HTMLTextAreaElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [trigger, setTrigger] = useState<import("../MentionMenu.js").Trigger | null>(null);
  const [sendKey, setSendKey] = useState<SendKey>(() => loadSendKey());
  useEffect(() => onClientPrefs(() => setSendKey(loadSendKey())), []);
  const fileRef = useRef<HTMLInputElement>(null);
  /** Which queued follow-up is being edited inline (null = none). */
  const [editingFollowUpId, setEditingFollowUpId] = useState<string | null>(null);
  const [editingFollowUpText, setEditingFollowUpText] = useState("");
  const editFollowUpRef = useRef<HTMLTextAreaElement>(null);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  /** Attachment thumbnail opened full-size (click to inspect before sending). */
  const [previewImage, setPreviewImage] = useState<PreviewImage | null>(null);
  const [localRefs, setLocalRefs] = useState<ComposerRef[]>([]);
  const refs = refsProp ?? localRefs;
  const setRefs = onRefsChange ?? setLocalRefs;
  const [dragging, setDragging] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  /** Guard against double Enter / double-click while a send is in flight. */
  const sendingRef = useRef(false);
  // Prompt-history browse: -1 = not browsing (the textarea behaves normally);
  // ≥ 0 = positioned in the newest-first history. The in-progress draft is
  // stashed on entry and restored when the user steps newer past the newest
  // entry — same round-trip semantics as the TUI composer.
  const histIdxRef = useRef(-1);
  const histDraftRef = useRef("");
  const histValueRef = useRef("");

  const addPathRef = (path: string, startLine?: number, endLine?: number): void => {
    const next = newComposerRef({ path, startLine, endLine });
    setRefs([...refs.filter((r) => r.id !== next.id), next]);
  };

  const addFiles = (files: File[]): void => {
    if (files.length === 0) return;
    setAttachError(null);
    void Promise.all(
      files.map((f) =>
        readAttachment(f).catch((err: unknown) => {
          setAttachError(`${f.name}: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        }),
      ),
    ).then((read) =>
      setAttachments((prev) => [...prev, ...read.filter((x): x is PendingAttachment => x !== null)]),
    );
  };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, size === "lg" ? 260 : 220)}px`;
  }, [value, size]);

  useEffect(() => {
    if (autoFocus && !disabled) ref.current?.focus();
  }, [autoFocus, disabled]);

  // Drop inline-edit state if the item left the queue (send-now / remove / drain).
  useEffect(() => {
    if (!editingFollowUpId) return;
    if (!followUps.some((f) => f.id === editingFollowUpId)) {
      setEditingFollowUpId(null);
      setEditingFollowUpText("");
    }
  }, [followUps, editingFollowUpId]);

  const canSend = !disabled && (value.trim() !== "" || attachments.length > 0 || refs.length > 0);
  const send = (delivery: "auto" | "queue" | "steer" = "auto"): void => {
    if (sendingRef.current || !canSend) return;
    const pendingAttachments = attachments;
    const pendingRefs = refs;
    const { images, files } = splitAttachments(pendingAttachments);
    const fallback =
      images.length > 0 && files.length === 0
        ? t("See the attached image.")
        : files.length > 0
          ? t("See the attached file.")
          : pendingRefs.length > 0
            ? ""
            : t("See the attached image.");
    const text = mergeRefsIntoPrompt(value.trim() || fallback, pendingRefs);
    if (!text.trim() && images.length === 0 && files.length === 0) return;
    const resolvedDelivery = busy ? delivery : "auto";
    // Clear optimistically for snappy UX, but restore the draft if the
    // server rejects the send — otherwise the text is lost and a retype
    // often produces a duplicate once the first request actually lands.
    // Remember what the user typed (not the mention-expanded wire text) so a
    // recall round-trips through the same composer state it was written in.
    if (value.trim() !== "") rememberPrompt(value);
    histIdxRef.current = -1;
    onChange("");
    setRefs([]);
    setAttachments([]);
    setAttachError(null);
    sendingRef.current = true;
    void Promise.resolve(
      onSend(
        text,
        images.length > 0 ? images : undefined,
        files.length > 0 ? files : undefined,
        resolvedDelivery,
      ),
    )
      .catch(() => {
        onChange(value);
        setRefs(pendingRefs);
        setAttachments(pendingAttachments);
      })
      .finally(() => {
        sendingRef.current = false;
      });
  };

  return (
    <div className="flex w-full flex-col gap-2">
      {pendingSteers.length > 0 && (
        <div
          className={`flex flex-col gap-1.5 rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-2.5 py-2${trackAnchor ? " ml-[18px]" : ""}`}
          aria-label={t("Pending injections")}
        >
          <div className="px-0.5 text-[11px] font-medium uppercase tracking-wide text-[var(--color-ink-dim)]">
            {t("Will apply after the current step")} · {pendingSteers.length}
          </div>
          {pendingSteers.map((text, i) => (
            <div
              key={`steer-${i}-${text.slice(0, 24)}`}
              className="rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-raised)] px-2 py-1.5 text-[12px] leading-5 text-[var(--color-ink)]"
            >
              <span className="line-clamp-3 whitespace-pre-wrap break-words">{text}</span>
            </div>
          ))}
        </div>
      )}
      {followUps.length > 0 && (
        <div
          className={`flex flex-col gap-1.5 rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)]/80 px-2.5 py-2${trackAnchor ? " ml-[18px]" : ""}`}
          aria-label={t("Queued messages")}
        >
          <div className="px-0.5 text-[11px] font-medium uppercase tracking-wide text-[var(--color-ink-faint)]">
            {t("Queued")} · {followUps.length}
          </div>
          {followUps.map((fu, i) => {
            const editing = editingFollowUpId === fu.id;
            return (
              <div
                key={fu.id}
                className="group flex items-start gap-1.5 rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface-raised)] px-2 py-1.5"
              >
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
                          setEditingFollowUpId(null);
                          setEditingFollowUpText("");
                          return;
                        }
                        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                          e.preventDefault();
                          const next = editingFollowUpText.trim();
                          if (!next || !onUpdateFollowUp) return;
                          void Promise.resolve(onUpdateFollowUp(fu.id, next)).then(() => {
                            setEditingFollowUpId(null);
                            setEditingFollowUpText("");
                          });
                        }
                      }}
                    />
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={!editingFollowUpText.trim() || !onUpdateFollowUp}
                        onClick={() => {
                          const next = editingFollowUpText.trim();
                          if (!next || !onUpdateFollowUp) return;
                          void Promise.resolve(onUpdateFollowUp(fu.id, next)).then(() => {
                            setEditingFollowUpId(null);
                            setEditingFollowUpText("");
                          });
                        }}
                        className="rounded-sm bg-[var(--color-accent)] px-2 py-1 text-[11px] font-medium text-white disabled:opacity-40"
                      >
                        {t("Save")}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingFollowUpId(null);
                          setEditingFollowUpText("");
                        }}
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
      )}
    <div className={trackAnchor ? "flex items-stretch" : undefined}>
      {trackAnchor ? <TrackGutter glyph="╰" end style={{ flex: "none" }} /> : null}
      <div className={trackAnchor ? "min-w-0 flex-1" : undefined}>
    <div
      onDragOver={(e) => {
        if (disabled || !e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => {
        setDragging(false);
        if (disabled) return;
        const files = filesFromList(e.dataTransfer.files);
        if (files.length === 0) return;
        e.preventDefault();
        addFiles(files);
      }}
      ref={boxRef}
      className={`relative overflow-hidden rounded-[16px] border bg-[var(--color-surface-raised)] shadow-[0_2px_12px_rgb(0_0_0/0.08)] transition-all focus-within:border-[var(--color-ink)]/35 focus-within:shadow-[0_2px_16px_rgb(0_0_0/0.1),0_0_0_2px_color-mix(in_srgb,var(--color-ink)_12%,transparent)] ${
        dragging ? "border-[var(--color-ink)]" : "border-[var(--color-edge-subtle)]"
      } ${disabled ? "opacity-60" : ""}`}
    >
      {(refs.length > 0 || attachments.length > 0) && (
        <div className="flex flex-wrap gap-2 px-3 pt-3">
          {refs.map((r) => (
            <div
              key={r.id}
              className="group relative flex max-w-[14rem] items-center gap-1.5 rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-2 py-1"
              title={formatComposerRef(r)}
            >
              <FileIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-dim)]" />
              <span className="truncate text-[11px] text-[var(--color-ink)]">{composerRefLabel(r)}</span>
              <button
                type="button"
                onClick={() => setRefs(refs.filter((x) => x.id !== r.id))}
                aria-label={t("Remove reference")}
                className="ml-0.5 flex h-4 w-4 items-center justify-center rounded-full text-[var(--color-ink-dim)] hover:bg-[var(--color-surface)] hover:text-[var(--color-ink)]"
              >
                <XIcon className="h-3 w-3" />
              </button>
            </div>
          ))}
          {attachments.map((a) => (
            <div key={a.id} className="group relative">
              {a.kind === "image" ? (
                <button
                  type="button"
                  onClick={() => setPreviewImage({ name: a.name, mediaType: a.mediaType, base64: a.base64 })}
                  title={t("Click to preview")}
                  aria-label={`${t("Preview")}: ${a.name}`}
                  className="block cursor-zoom-in overflow-hidden rounded-sm border border-[var(--color-edge)] transition-colors hover:border-[var(--color-ink-faint)]"
                >
                  <img
                    src={imageDataUrl(a)}
                    alt={a.name}
                    className="h-16 w-16 object-cover"
                  />
                </button>
              ) : (
                <div
                  title={a.name}
                  className="flex h-16 max-w-[10rem] items-center gap-2 rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface-sunken)] px-2.5"
                >
                  <FileIcon className="h-4 w-4 shrink-0 text-[var(--color-ink-dim)]" />
                  <span className="truncate text-[11px] text-[var(--color-ink)]">{a.name}</span>
                </div>
              )}
              <button
                type="button"
                onClick={() => setAttachments((prev) => prev.filter((x) => x.id !== a.id))}
                aria-label={t("Remove attachment")}
                className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-[var(--color-ink)] text-[var(--color-surface)] opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100"
              >
                <XIcon className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}
      {attachError && <div className="px-4 pt-2 text-[11px] text-[var(--color-remove)]">{attachError}</div>}
      {menuProvider && (
        <MentionMenu
          trigger={trigger}
          provider={menuProvider}
          anchorRef={boxRef}
          onClose={() => setTrigger(null)}
          onPick={({ insert, keepOpen }) => {
            if (!trigger) return;
            // Final @file/@dir/@git pick → chip (atomic), not plain text.
            if (
              !keepOpen &&
              trigger.kind === "at" &&
              trigger.atKind &&
              (trigger.atKind === "file" || trigger.atKind === "dir" || trigger.atKind === "git") &&
              insert.startsWith("@")
            ) {
              const token = insert.trim().replace(/^@/, "");
              addPathRef(token);
              const cleared = value.slice(0, trigger.start) + value.slice(trigger.end);
              onChange(cleared);
              setTrigger(null);
              requestAnimationFrame(() => {
                const el = ref.current;
                if (el) {
                  el.focus();
                  el.setSelectionRange(trigger.start, trigger.start);
                }
              });
              return;
            }
            const applied = applyPick(value, trigger, insert);
            onChange(applied.text);
            // A category pick (keepOpen) keeps the menu up, re-detecting the
            // now `@kind:` trigger so the next keystrokes query that category.
            setTrigger(keepOpen ? detectTrigger(applied.text, applied.caret) : null);
            requestAnimationFrame(() => {
              const el = ref.current;
              if (el) {
                el.focus();
                el.setSelectionRange(applied.caret, applied.caret);
              }
            });
          }}
        />
      )}
      <textarea
        ref={ref}
        value={value}
        rows={1}
        onChange={(e) => {
          onChange(e.target.value);
          if (menuProvider) {
            setTrigger(detectTrigger(e.target.value, e.target.selectionStart ?? e.target.value.length));
          }
        }}
        onCompositionEnd={(e) => {
          // IME commits deliver the final text through an event sequence that
          // varies across platforms — the last input event can carry the
          // pre-commit composition string, or the caret can lag behind the
          // committed text. Re-detecting here, after composition settles, is
          // what keeps the menu open for IME users instead of flashing closed.
          if (menuProvider) {
            const el = e.currentTarget;
            requestAnimationFrame(() => {
              setTrigger(detectTrigger(el.value, el.selectionStart ?? el.value.length));
            });
          }
        }}
        onClick={(e) => {
          if (menuProvider) {
            const el = e.currentTarget;
            setTrigger(detectTrigger(el.value, el.selectionStart ?? el.value.length));
          }
        }}
        onPaste={(e) => {
          const files = filesFromList(e.clipboardData.files);
          if (files.length === 0) return;
 // Keep text paste when the clipboard has no files; only claim file pastes.
          if (!files.some(isImageFile) && !files.some((f) => f.size > 0)) return;
          e.preventDefault();
          addFiles(files);
        }}
        onKeyDown={(e) => {
 // IME composition (Chinese/Japanese input) uses Enter to commit a
 // candidate; that must not send the message.
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          // Let the mention/command menu consume navigation + pick keys first.
          if (menuProvider && trigger && mentionMenuHandleKey(e)) {
            e.preventDefault();
            return;
          }
          // Atomic @mention delete: remove whole `@path` / `@path:L1-2` token.
          if ((e.key === "Backspace" || e.key === "Delete") && !e.metaKey && !e.ctrlKey && !e.altKey) {
            const el = ref.current;
            if (el && el.selectionStart === el.selectionEnd) {
              const span = findMentionAtCaret(
                value,
                el.selectionStart,
                e.key === "Backspace" ? "backspace" : "delete",
              );
              if (span) {
                e.preventDefault();
                const next = value.slice(0, span.start) + value.slice(span.end);
                onChange(next);
                requestAnimationFrame(() => {
                  el.setSelectionRange(span.start, span.start);
                  if (menuProvider) setTrigger(detectTrigger(next, span.start));
                });
                return;
              }
            }
          }
          // History browse on vertical edges, mirroring the TUI composer:
          // ArrowUp on the first line (or in an empty box) recalls older
          // prompts; ArrowDown on the last line steps newer and finally back
          // to the stashed draft. Mid-text arrows keep their caret meaning.
          if (
            (e.key === "ArrowUp" || e.key === "ArrowDown") &&
            !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey
          ) {
            const el = ref.current;
            if (el && el.selectionStart === el.selectionEnd) {
              const onFirstLine = !value.slice(0, el.selectionStart).includes("\n");
              const onLastLine = !value.slice(el.selectionEnd).includes("\n");
              // Editing a recalled entry ends the browse: the index only
              // survives while the text is still exactly what recall put
              // there, so typed input never triggers a surprise jump.
              if (histIdxRef.current >= 0 && value !== histValueRef.current) {
                histIdxRef.current = -1;
              }
              const browsing = histIdxRef.current >= 0;
              const wantOlder = e.key === "ArrowUp" && onFirstLine;
              const wantNewer = e.key === "ArrowDown" && onLastLine && browsing;
              if (wantOlder || wantNewer) {
                const entries = loadPromptHistory();
                const next = browseStep(entries, histIdxRef.current, wantOlder ? -1 : 1);
                if (next !== histIdxRef.current && (next >= 0 || browsing)) {
                  e.preventDefault();
                  if (!browsing) histDraftRef.current = value;
                  histIdxRef.current = next;
                  const recalled = next >= 0 ? entries[next] : histDraftRef.current;
                  histValueRef.current = recalled;
                  onChange(recalled);
                  return;
                }
              }
            }
          }
          if (e.key === "Enter" && !e.shiftKey) {
            const mod = e.metaKey || e.ctrlKey;
            if (sendKey === "mod-enter" && !mod) {
              // Enter inserts a newline; Ctrl/Cmd+Enter sends.
            } else {
              e.preventDefault();
              if (mod && busy) send("queue");
              else if (busy) send("steer");
              else send("auto");
            }
          } else if (e.key === "Escape" && busy) {
            e.preventDefault();
            onStop();
          }
        }}
        placeholder={
          placeholder ??
          (busy
            ? t("Enter=steer · ⌘↵/Ctrl↵=queue…")
            : sendKey === "mod-enter"
              ? t("Ctrl+Enter to send · Enter for newline")
              : t("Ask CodePilot…"))
        }
        disabled={disabled}
        aria-label={t("Prompt")}
        className={`block w-full resize-none bg-transparent px-4 text-[var(--color-ink)] outline-none focus-visible:outline-none placeholder:text-[var(--color-ink-faint)] ${
          size === "lg" ? "min-h-20 pt-4 pb-2 text-[15px] leading-6" : "min-h-11 pt-3 pb-1 text-[13px] leading-6"
        }`}
      />
      <div
        className={`flex items-center px-2.5 ${compact ? "gap-1" : "gap-2"} ${
          statusBar ? "pb-1.5" : "pb-2.5"
        }`}
      >
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            addFiles(filesFromList(e.target.files));
            e.target.value = "";
          }}
        />
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={disabled}
          title={t("Attach files (or paste / drop; @path/to/image.png also works)")}
          aria-label={t("Attach files")}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-[var(--color-ink-faint)] transition-colors hover:bg-[var(--color-surface-sunken)] hover:text-[var(--color-ink)] disabled:cursor-not-allowed"
        >
          <PlusIcon className="h-4 w-4" />
        </button>
        {modes.length > 1 && mode && onMode && (
          <ModeSwitch mode={mode} modes={modes} onMode={onMode} disabled={disabled} compact={compact} />
        )}
        <div className="min-w-0 flex-1" aria-hidden="true" />
        {/* Model sits by send; overflow-visible so the menu isn't clipped. */}
        {footer ? (
          <div className="min-w-0 max-w-[55%] shrink overflow-visible">{footer}</div>
        ) : null}
        {busy && (
          <button
            type="button"
            onClick={() => send("queue")}
            disabled={!canSend}
            title={t("Queue for after this run finishes (⌘↵/Ctrl↵)")}
            aria-label={t("Queue for after this run")}
            className="flex h-8 shrink-0 items-center gap-1 rounded-sm border border-[var(--color-edge)] px-2.5 text-[11px] text-[var(--color-ink-dim)] transition-colors hover:bg-[var(--color-surface-sunken)] hover:text-[var(--color-ink)] disabled:cursor-not-allowed disabled:opacity-30"
          >
            {t("Queue")}
          </button>
        )}
        {busy ? (
          <>
            <button
              type="button"
              onClick={() => send("steer")}
              disabled={!canSend}
              title={t("Steer the current run (Enter)")}
              aria-label={t("Steer")}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--color-ink)] text-[var(--color-bg)] transition-colors hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-30"
            >
              <SendIcon className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onStop}
              title={`${t("Stop")} (Esc)`}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--color-ink)] text-[var(--color-bg)] transition-colors hover:opacity-85"
            >
              <StopIcon className="h-3.5 w-3.5" />
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={() => send("auto")}
            disabled={!canSend}
            title={t("Enter to send · Shift+Enter for newline")}
            aria-label={t("Send")}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--color-ink)] text-[var(--color-bg)] transition-colors hover:opacity-85 disabled:cursor-not-allowed disabled:opacity-30"
          >
            <SendIcon className="h-4 w-4" />
          </button>
        )}
      </div>
      {statusBar ? (
        <div className="flex min-w-0 items-center gap-2 bg-[var(--color-surface-sunken)]/55 px-3 py-2 text-[11px] leading-4 text-[var(--color-ink-faint)]">
          {statusBar}
        </div>
      ) : null}
    </div>
      </div>
    </div>
    {previewImage && <ImageLightbox image={previewImage} onClose={() => setPreviewImage(null)} />}
    </div>
  );
}
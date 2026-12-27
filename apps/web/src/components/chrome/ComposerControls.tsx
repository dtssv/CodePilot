import { useRef } from "react";
import type { AgentMode } from "@codepilot/core";
import { filesFromList, imageDataUrl, isImageFile, type PendingAttachment } from "../../state/attachments.js";
import { formatComposerRef, composerRefLabel, type ComposerRef } from "../../state/composerRefs.js";
import { t } from "../../i18n.js";
import type { SendKey } from "../../prefs.js";
import { MentionMenu, detectTrigger, applyPick, type MenuProvider, type Trigger } from "../MentionMenu.js";
import { FileIcon, PlusIcon, SendIcon, StopIcon, XIcon } from "../Icons.js";
import type { PreviewImage } from "../ImageLightbox.js";
import { ModeSwitch } from "./ModeSwitch.js";
import { handleTextareaKeyDown, type HistoryRefs } from "./composerTextareaKeys.js";

interface ComposerChipsProps {
  refs: ComposerRef[];
  onRemoveRef(id: string): void;
  attachments: PendingAttachment[];
  onRemoveAttachment(id: string): void;
  onPreview(image: PreviewImage): void;
}

export function ComposerChips({ refs, onRemoveRef, attachments, onRemoveAttachment, onPreview }: ComposerChipsProps): React.ReactElement {
  return (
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
            onClick={() => onRemoveRef(r.id)}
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
              onClick={() =>
                onPreview({
                  name: a.name,
                  mediaType: a.mediaType,
                  base64: a.base64,
                })
              }
              title={t("Click to preview")}
              aria-label={`${t("Preview")}: ${a.name}`}
              className="block cursor-zoom-in overflow-hidden rounded-sm border border-[var(--color-edge)] transition-colors hover:border-[var(--color-ink-faint)]"
            >
              <img src={imageDataUrl(a)} alt={a.name} className="h-16 w-16 object-cover" />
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
            onClick={() => onRemoveAttachment(a.id)}
            aria-label={t("Remove attachment")}
            className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-[var(--color-ink)] text-[var(--color-surface)] opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100"
          >
            <XIcon className="h-3 w-3" />
          </button>
        </div>
      ))}
    </div>
  );
}

interface ComposerMenuProps {
  trigger: Trigger | null;
  provider: MenuProvider;
  anchorRef: React.RefObject<HTMLDivElement>;
  value: string;
  onChange(v: string): void;
  addPathRef(path: string, startLine?: number, endLine?: number): void;
  setTrigger(trigger: Trigger | null): void;
  textareaRef: React.RefObject<HTMLTextAreaElement>;
}

export function ComposerMenu({ trigger, provider, anchorRef, value, onChange, addPathRef, setTrigger, textareaRef }: ComposerMenuProps): React.ReactElement {
  return (
    <MentionMenu
      trigger={trigger}
      provider={provider}
      anchorRef={anchorRef}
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
            const el = textareaRef.current;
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
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(applied.caret, applied.caret);
          }
        });
      }}
    />
  );
}

interface ComposerTextareaProps {
  textareaRef: React.RefObject<HTMLTextAreaElement>;
  value: string;
  onChange(v: string): void;
  menuProvider?: MenuProvider | undefined;
  trigger: Trigger | null;
  setTrigger(trigger: Trigger | null): void;
  addFiles(files: File[]): void;
  sendKey: SendKey;
  busy: boolean;
  send(delivery?: "auto" | "queue" | "steer"): void;
  onStop(): void;
  disabled: boolean;
  size: "md" | "lg";
  placeholder?: string | undefined;
  hist: HistoryRefs;
}

export function ComposerTextarea({
  textareaRef,
  value,
  onChange,
  menuProvider,
  trigger,
  setTrigger,
  addFiles,
  sendKey,
  busy,
  send,
  onStop,
  disabled,
  size,
  placeholder,
  hist,
}: ComposerTextareaProps): React.ReactElement {
  const resolvedPlaceholder =
    placeholder ?? (busy ? t("Enter=steer · ⌘↵/Ctrl↵=queue…") : sendKey === "mod-enter" ? t("Ctrl+Enter to send · Enter for newline") : t("Ask CodePilot…"));

  return (
    <textarea
      ref={textareaRef}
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
      onKeyDown={(e) =>
        handleTextareaKeyDown(e, {
          value,
          textareaRef,
          menuProvider,
          trigger,
          setTrigger,
          onChange,
          sendKey,
          busy,
          send,
          onStop,
          hist,
        })
      }
      placeholder={resolvedPlaceholder}
      disabled={disabled}
      aria-label={t("Prompt")}
      className={`block w-full resize-none bg-transparent px-4 text-[var(--color-ink)] outline-none focus-visible:outline-none placeholder:text-[var(--color-ink-faint)] ${
        size === "lg" ? "min-h-20 pt-4 pb-2 text-[15px] leading-6" : "min-h-11 pt-3 pb-1 text-[13px] leading-6"
      }`}
    />
  );
}

interface ComposerActionsProps {
  disabled: boolean;
  onAttach(files: File[]): void;
  modes: AgentMode[];
  mode?: AgentMode | undefined;
  onMode?: ((m: AgentMode) => void) | undefined;
  compact: boolean;
  footer?: React.ReactNode;
  busy: boolean;
  canSend: boolean;
  send(delivery?: "auto" | "queue" | "steer"): void;
  onStop(): void;
  statusBar?: React.ReactNode;
}

export function ComposerActions({
  disabled,
  onAttach,
  modes,
  mode,
  onMode,
  compact,
  footer,
  busy,
  canSend,
  send,
  onStop,
  statusBar,
}: ComposerActionsProps): React.ReactElement {
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <div className={`flex items-center px-2.5 ${compact ? "gap-1" : "gap-2"} ${statusBar ? "pb-1.5" : "pb-2.5"}`}>
        <input
          ref={fileRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            onAttach(filesFromList(e.target.files));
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
        {modes.length > 1 && mode && onMode && <ModeSwitch mode={mode} modes={modes} onMode={onMode} disabled={disabled} compact={compact} />}
        <div className="min-w-0 flex-1" aria-hidden="true" />
        {/* Model sits by send; overflow-visible so the menu isn't clipped. */}
        {footer ? <div className="min-w-0 max-w-[55%] shrink overflow-visible">{footer}</div> : null}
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
    </>
  );
}

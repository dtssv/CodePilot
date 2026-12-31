// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import type { AgentMode, FollowUpItem, ImageAttachment, PromptFile } from "@codepilot/core";

import type { PendingAttachment } from "../../state/attachments.js";
import { newComposerRef, type ComposerRef } from "../../state/composerRefs.js";
import { loadSendKey, onClientPrefs, type SendKey } from "../../prefs.js";
import type { Trigger } from "../MentionMenu.js";
import { ImageLightbox, type PreviewImage } from "../ImageLightbox.js";
import { TrackGutter } from "../transcript/Track.js";
import { FollowUpQueue, PendingSteers } from "./ComposerQueue.js";
import { ComposerActions, ComposerChips, ComposerMenu, ComposerTextarea } from "./ComposerControls.js";
import { attachReadFiles, createDragHandlers, dispatchSend } from "./composerSend.js";

export interface ComposerProps {
  value: string;
  onChange(v: string): void;
  /** Structured file/selection refs shown as chips (atomic remove). */
  refs?: ComposerRef[];
  onRefsChange?(refs: ComposerRef[]): void;
  /** Resolves when the server accepted the prompt. Reject on failure so the
   * composer can restore the draft (avoids lost text + accidental double-send). */
  onSend(text: string, images?: ImageAttachment[], files?: PromptFile[], delivery?: "auto" | "queue" | "steer"): void | Promise<void>;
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
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [sendKey, setSendKey] = useState<SendKey>(() => loadSendKey());
  useEffect(() => onClientPrefs(() => setSendKey(loadSendKey())), []);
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
    attachReadFiles(files, setAttachments, setAttachError);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: textarea height tracks the controlled value and size
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, size === "lg" ? 260 : 220)}px`;
  }, [size, value]);

  useEffect(() => {
    if (autoFocus && !disabled) ref.current?.focus();
  }, [autoFocus, disabled]);

  const canSend = !disabled && (value.trim() !== "" || attachments.length > 0 || refs.length > 0);
  const send = (delivery: "auto" | "queue" | "steer" = "auto"): void => {
    dispatchSend(delivery, {
      sendingRef,
      canSend,
      attachments,
      refs,
      value,
      busy,
      onChange,
      setRefs,
      setAttachments,
      setAttachError,
      onSend,
      histIdxRef,
    });
  };

  return (
    <div className="flex w-full flex-col gap-2">
      {pendingSteers.length > 0 && <PendingSteers items={pendingSteers} trackAnchor={trackAnchor} />}
      {followUps.length > 0 && (
        <FollowUpQueue
          items={followUps}
          trackAnchor={trackAnchor}
          sendingRef={sendingRef}
          onRemoveFollowUp={onRemoveFollowUp}
          onUpdateFollowUp={onUpdateFollowUp}
          onSendFollowUpNow={onSendFollowUpNow}
        />
      )}
      <div className={trackAnchor ? "flex items-stretch" : undefined}>
        {trackAnchor ? <TrackGutter glyph="╰" end style={{ flex: "none" }} /> : null}
        <div className={trackAnchor ? "min-w-0 flex-1" : undefined}>
          <div
            {...createDragHandlers(disabled, setDragging, addFiles)}
            ref={boxRef}
            className={`relative overflow-hidden rounded-[16px] border bg-[var(--color-surface-raised)] shadow-[0_2px_12px_rgb(0_0_0/0.08)] transition-all focus-within:border-[var(--color-ink)]/35 focus-within:shadow-[0_2px_16px_rgb(0_0_0/0.1),0_0_0_2px_color-mix(in_srgb,var(--color-ink)_12%,transparent)] ${
              dragging ? "border-[var(--color-ink)]" : "border-[var(--color-edge-subtle)]"
            } ${disabled ? "opacity-60" : ""}`}
          >
            {(refs.length > 0 || attachments.length > 0) && (
              <ComposerChips
                refs={refs}
                onRemoveRef={(id) => setRefs(refs.filter((x) => x.id !== id))}
                attachments={attachments}
                onRemoveAttachment={(id) => setAttachments((prev) => prev.filter((x) => x.id !== id))}
                onPreview={setPreviewImage}
              />
            )}
            {attachError && <div className="px-4 pt-2 text-[11px] text-[var(--color-remove)]">{attachError}</div>}
            {menuProvider && (
              <ComposerMenu
                trigger={trigger}
                provider={menuProvider}
                anchorRef={boxRef}
                value={value}
                onChange={onChange}
                addPathRef={addPathRef}
                setTrigger={setTrigger}
                textareaRef={ref}
              />
            )}
            <ComposerTextarea
              textareaRef={ref}
              value={value}
              onChange={onChange}
              menuProvider={menuProvider}
              trigger={trigger}
              setTrigger={setTrigger}
              addFiles={addFiles}
              sendKey={sendKey}
              busy={busy}
              send={send}
              onStop={onStop}
              disabled={disabled}
              size={size}
              placeholder={placeholder}
              hist={{
                idx: histIdxRef,
                draft: histDraftRef,
                value: histValueRef,
              }}
            />
            <ComposerActions
              disabled={disabled}
              onAttach={addFiles}
              modes={modes}
              mode={mode}
              onMode={onMode}
              compact={compact}
              footer={footer}
              busy={busy}
              canSend={canSend}
              send={send}
              onStop={onStop}
              statusBar={statusBar}
            />
          </div>
        </div>
      </div>
      {previewImage && <ImageLightbox image={previewImage} onClose={() => setPreviewImage(null)} />}
    </div>
  );
}

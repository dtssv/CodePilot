// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order

import type { ImageAttachment, PlanStep, SavedUpload } from "@codepilot/core";
import { attemptRowCopy, compactionAnnotation, compactionTitle, errorRecoveryCopy, formatCopy, noticeKindLabel, retryRowCopy } from "@codepilot/ui-kit";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { getLocale, t } from "../../i18n.js";
import { imageDataUrl } from "../../state/images.js";
import { formatUserMessageTime } from "../../state/messageTime.js";
import type { Activity } from "../../state/reducer.js";
import type { MessageRow, TeamRow } from "../../state/rows.js";
import type { TurnPart } from "../../state/selectors.js";
import { planProgress } from "../../state/selectors.js";
import {
  AlertIcon,
  CheckIcon,
  ChevronIcon,
  CopyIcon,
  FileIcon,
  ForkIcon,
  LayersIcon,
  PencilIcon,
  RefreshIcon,
  SparkIcon,
  SpinnerIcon,
  UndoIcon,
  UsersIcon,
} from "../Icons.js";
import { ImageLightbox, type PreviewImage } from "../ImageLightbox.js";
import { Markdown } from "../Markdown.js";
import { ThinkingText } from "../ThinkingText.js";
import { EditUserMessageContext, ForkUserMessageContext, HistoryMediaFetchContext, MediaImageFetchContext, UndoUserMessageContext } from "./contexts.js";
import { TrackRow } from "./Track.js";
import type { Density } from "./types.js";
import { USER_PROMPT_FOLD_SHOW, userPromptLineCount, userPromptNeedsFold } from "./userPromptFold.js";

/** One inline image, lazily fetching offloaded history bytes on mount. */
function ImageThumb({ img }: { img: ImageAttachment }): React.ReactElement {
  const fetchHistory = useContext(HistoryMediaFetchContext);
  const [loaded, setLoaded] = useState<{ mediaType: string; base64: string } | null | undefined>(() =>
    img.base64 ? { mediaType: img.mediaType, base64: img.base64 } : undefined,
  );
  useEffect(() => {
    if (img.base64) {
      setLoaded((prev) => (prev && prev.mediaType === img.mediaType && prev.base64 === img.base64 ? prev : { mediaType: img.mediaType, base64: img.base64 }));
      return;
    }
    if (!img.mediaId || !fetchHistory) {
      setLoaded(null);
      return;
    }
    let alive = true;
    setLoaded(undefined);
    void fetchHistory(img.mediaId)
      .then((result) => {
        if (alive) setLoaded(result);
      })
      .catch(() => {
        if (alive) setLoaded(null);
      });
    return () => {
      alive = false;
    };
  }, [fetchHistory, img.base64, img.mediaId, img.mediaType]);
  if (loaded === undefined) {
    return <div className="h-24 w-24 animate-pulse rounded-[10px] bg-[var(--color-surface-sunken)]" aria-hidden="true" />;
  }
  if (loaded === null) {
    return (
      <div className="flex h-24 w-24 items-center justify-center rounded-[10px] border border-[var(--color-edge-subtle)] px-2 text-center text-[11px] text-[var(--color-ink-faint)]">
        {t("Image unavailable")}
      </div>
    );
  }
  const dataUrl = imageDataUrl({ ...img, mediaType: loaded.mediaType, base64: loaded.base64 });
  return (
    <button
      type="button"
      onClick={() => {
        const w = window.open();
        if (!w) return;
        const full = w.document.createElement("img");
        full.src = dataUrl;
        full.style.maxWidth = "100%";
        w.document.body.appendChild(full);
      }}
      className="overflow-hidden rounded-[10px] border border-[var(--color-edge-subtle)]"
    >
      <img src={dataUrl} alt="" className="max-h-48 max-w-72 object-contain" />
    </button>
  );
}

/** Thumbnails; click opens the full image in a new tab. */
export function ImageStrip({ images }: { images: ImageAttachment[] }): React.ReactElement {
  return (
    <div className="flex max-w-[88%] flex-wrap justify-end gap-2">
      {images.map((img, i) => (
        <ImageThumb key={img.mediaId ?? i} img={img} />
      ))}
    </div>
  );
}

export function FileStrip({ files }: { files: SavedUpload[] }): React.ReactElement {
  return (
    <div className="flex max-w-[88%] flex-wrap justify-end gap-2">
      {files.map((f) => (
        <div key={f.path} title={f.path} className="flex max-w-[14rem] items-center gap-1.5 rounded-[10px] bg-[var(--color-surface-sunken)] px-2.5 py-1.5">
          <FileIcon className="h-3.5 w-3.5 shrink-0 text-[var(--color-ink-dim)]" />
          <span className="truncate text-[12px] text-[var(--color-ink)]">{f.name}</span>
        </div>
      ))}
    </div>
  );
}

/** Drop the machine-facing upload note from older sessions that baked it into
 * the user message text. New sessions keep the note out of the event. */
function scrubUploadNote(text: string): string {
  return text.replace(/\n*\nAttached files \(saved in the workspace[\s\S]*$/i, "").trim();
}

/** Collapsible "extended thinking" block shown above an assistant answer.
 * Auto-expands while the model is still thinking (no answer text yet) so the
 * user sees live progress; collapses once the answer starts. */
export function ReasoningBlock({ text, streaming }: { text: string; streaming: boolean }): React.ReactElement {
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const open = userToggled ?? streaming;
  // Collapsed thinking is a quiet label: the model's chain-of-thought stays
  // behind the click, never as a preview that leaks English reasoning into a
  // Chinese session scan.
  return (
    <div className="mb-0.5">
      <button
        type="button"
        onClick={() => setUserToggled(!open)}
        className="flex w-full items-center gap-1.5 py-0.5 text-left text-[13px] text-[var(--color-ink-faint)] transition-colors hover:text-[var(--color-ink-dim)]"
      >
        <span className="shrink-0">{streaming && !userToggled ? t("Thinking") : t("Thought")}</span>
        <ChevronIcon open={open} className="h-3 w-3 shrink-0 opacity-50" />
      </button>
      {open && <ThinkingText text={text} active={streaming} className="py-1 text-[12px] leading-5 text-[var(--color-ink-dim)]" />}
    </div>
  );
}

/** Mid-run inject — left-aligned chip inside the turn, not a chat bubble. */
export function SteerChip({ text, density }: { text: string; density: Density }): React.ReactElement | null {
  const body = text.trim();
  if (!body) return null;
  return (
    <div
      className={`flex animate-fade-in items-start gap-2 rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)] px-2.5 py-1.5 ${
        density === "compact" ? "text-[12px]" : "text-[13px]"
      }`}
    >
      <span className="mt-0.5 shrink-0 rounded-sm bg-[var(--color-surface-hover)] px-1.5 py-0.5 text-[11px] font-medium uppercase tracking-wide text-[var(--color-ink-dim)]">
        {t("Injected")}
      </span>
      <span className="min-w-0 flex-1 text-[var(--color-ink)]">
        <FoldedUserText text={body} className="whitespace-pre-wrap break-words leading-5" />
      </span>
    </div>
  );
}

/** The core appends an `<undo_notice>` user-role message so the MODEL sees
 * the reverted state — but rendered raw it would be an XML-flavored bubble.
 * Distill it to a quiet system row: what was reverted, in the user's words. */
function UndoNoticeRow({ text }: { text: string }): React.ReactElement {
  const m = text.match(/reverted by the user \(\/undo: ([^)]+)\)/);
  const label = m?.[1]?.trim();
  return (
    <div className="flex animate-fade-in items-center gap-2 py-1 text-[12px] text-[var(--color-ink-faint)]">
      <UndoIcon className="h-3 w-3 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{label ? `${t("Turn file edits reverted")} — ${label}` : t("Turn file edits reverted")}</span>
    </div>
  );
}

export { formatUserMessageTime } from "../../state/messageTime.js";

export function MessageView({ msg, density, at }: { msg: MessageRow; density: Density; at?: number }): React.ReactElement | null {
  // Assistant text is rendered inside AssistantTurnView (one avatar per Q&A).
  if (msg.role !== "user") return null;
  if (msg.text.trimStart().startsWith("<undo_notice>")) {
    return <UndoNoticeRow text={msg.text} />;
  }
  if (msg.steer) {
    return <SteerChip text={scrubUploadNote(msg.text)} density={density} />;
  }
  return <UserMessageView msg={msg} density={density} at={at} />;
}

/** User question as a track section start: left-aligned, no bubble. A short
 * single-paragraph question is the section title (20px bold); longer ones
 * render as regular body text so a pasted stack trace doesn't scream.
 * Forking ends the copy right before this message — the next prompt in the
 * fork replaces it while the original session keeps every event. */
function UserMessageView({ msg, at }: { msg: MessageRow; density: Density; at?: number }): React.ReactElement {
  const onFork = useContext(ForkUserMessageContext);
  const onEdit = useContext(EditUserMessageContext);
  const undoAnchor = useContext(UndoUserMessageContext);
  const text = scrubUploadNote(msg.text);
  const isTitle = text !== "" && !text.includes("\n") && text.length <= 80;
  const stamp = at !== undefined ? formatUserMessageTime(at, getLocale()) : "";
  return (
    <div className="cp-user-turn animate-fade-in">
      <TrackRow className="cp-user-lead">
        <div className="h-5" />
      </TrackRow>
      {msg.images && msg.images.length > 0 && (
        <TrackRow>
          <div className="pb-1">
            <ImageStrip images={msg.images} />
          </div>
        </TrackRow>
      )}
      {msg.files && msg.files.length > 0 && (
        <TrackRow>
          <div className="pb-1">
            <FileStrip files={msg.files} />
          </div>
        </TrackRow>
      )}
      {text ? (
        <TrackRow glyph="◆" tone="ink" glyphTop={isTitle ? 20 : 13}>
          <div className="flex flex-col items-end">
            <div
              className={`max-w-[85%] rounded-[14px] bg-[var(--color-user-fill)] px-3.5 py-2 text-[var(--color-ink)] ${
                isTitle ? "text-[15px] leading-6 font-medium" : "text-[14px] leading-6"
              }`}
            >
              <FoldedUserText text={text} className="whitespace-pre-wrap break-words" fadeColor="var(--color-user-fill)" />
            </div>
            {/* One action cluster under the bubble. Undo sits first because
                reverting is the consequential action; the sent time closes
                the same row. The cluster stays visible so the actions are
                findable without hovering. */}
            <div className="cp-msg-actions">
              {undoAnchor?.messageId === msg.id ? (
                <button type="button" title={t("Undo this turn's file edits")} onClick={() => undoAnchor.undo()} className="cp-msg-action">
                  <UndoIcon className="h-3.5 w-3.5" />
                </button>
              ) : null}
              <CopyIconButton text={text} className="cp-msg-action" />
              {onEdit ? (
                <button
                  type="button"
                  title={t("Edit this message — continue in a copy, original untouched")}
                  onClick={() => onEdit(msg.id, text)}
                  className="cp-msg-action"
                >
                  <PencilIcon className="h-3.5 w-3.5" />
                </button>
              ) : null}
              {onFork ? (
                <button type="button" title={t("Create a new session from this message")} onClick={() => onFork(msg.id)} className="cp-msg-action">
                  <ForkIcon className="h-3.5 w-3.5" />
                </button>
              ) : null}
              {stamp ? <span className="cp-msg-stamp tabular-nums">{stamp}</span> : null}
            </div>
          </div>
        </TrackRow>
      ) : null}
    </div>
  );
}

/** Long user text stays in the document and is clipped to the first lines, so
 * copy still returns the whole prompt. Past 12 lines the clip shows 8. */
function FoldedUserText({ text, className, fadeColor }: { text: string; className: string; fadeColor?: string }): React.ReactElement {
  const bodyRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [lines, setLines] = useState(0);
  const [lineHeight, setLineHeight] = useState(24);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => {
      const prevMax = el.style.maxHeight;
      const prevOverflow = el.style.overflow;
      el.style.maxHeight = "none";
      el.style.overflow = "visible";
      const measured = Number.parseFloat(getComputedStyle(el).lineHeight);
      const lh = Number.isFinite(measured) && measured > 0 ? measured : 24;
      setLineHeight(lh);
      setLines(userPromptLineCount(el.scrollHeight, lh));
      el.style.maxHeight = prevMax;
      el.style.overflow = prevOverflow;
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const folded = userPromptNeedsFold(lines) && !expanded;
  return (
    <div>
      <div
        ref={bodyRef}
        className={className}
        style={
          folded
            ? {
                maxHeight: lineHeight * USER_PROMPT_FOLD_SHOW,
                overflow: "hidden",
                ...(fadeColor
                  ? {
                      maskImage: `linear-gradient(to bottom, #000 60%, transparent)`,
                      WebkitMaskImage: `linear-gradient(to bottom, #000 60%, transparent)`,
                    }
                  : {}),
              }
            : undefined
        }
      >
        {text}
      </div>
      {userPromptNeedsFold(lines) ? (
        <button
          type="button"
          className="mt-1 text-[12px] text-[var(--color-ink-dim)] hover:text-[var(--color-ink)]"
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? t("Show less") : t("Expand")}
        </button>
      ) : null}
    </div>
  );
}

/** Icon-only copy affordance for hover action rows (user bubble, code blocks). */
export function CopyIconButton({ text, className }: { text: string; className?: string }): React.ReactElement {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title={copied ? t("Copied") : t("Copy")}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
      className={className ?? "rounded-sm p-0.5 text-[var(--color-ink-faint)] hover:text-[var(--color-ink)]"}
    >
      {copied ? <CheckIcon className="h-3.5 w-3.5" /> : <CopyIcon className="h-3.5 w-3.5" />}
    </button>
  );
}

export function CopyButton({ text }: { text: string }): React.ReactElement {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      title={t("Copy")}
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
      className="inline-flex items-center gap-1 rounded-sm px-1 hover:text-[var(--color-ink)]"
    >
      {copied ? <CheckIcon className="h-3 w-3" /> : <CopyIcon className="h-3 w-3" />}
      {copied ? t("Copied") : t("Copy")}
    </button>
  );
}

/** "Waiting for model · 12s" / "Running bash, grep · 34s" — tells the user
 * whether a slow turn is stuck on the provider or on a tool. */
export function ActivityRow({ activity, plan }: { activity?: Activity; plan?: PlanStep[] }): React.ReactElement {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      setNow(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, []);
  // Tie the live indicator to the current plan step so the user sees progress
  // mid-task even between the model's plan_update calls (which it tends to
  // batch to the end). Shows "Step N/M: <title>" above the tool/model line.
  const progress = plan && plan.length > 0 ? planProgress(plan) : undefined;
  const stepLabel =
    progress?.current && progress.total > 0
      ? `${t("Step")} ${Math.min(progress.done + 1, progress.total)}/${progress.total}: ${progress.current.title}`
      : undefined;
  if (!activity) return <ThinkingRow label={stepLabel ?? t("Thinking")} sub={stepLabel ? t("Thinking") : undefined} />;
  const secs = Math.max(0, Math.round((now - activity.since) / 1000));
  const detail = activity.phase === "model" ? t("Waiting for model response") : `${t("Running tools")}: ${(activity.tools ?? []).join(", ")}`;
  // When a plan step is active, lead with it and demote the tool/model line to
  // a dim sub-label; otherwise keep the original single line.
  if (stepLabel) return <ThinkingRow label={stepLabel} sub={`${detail} · ${secs}s`} />;
  return <ThinkingRow label={`${detail} · ${secs}s`} />;
}

export function ThinkingRow({ label, sub }: { label: string; sub?: string }): React.ReactElement {
  return (
    <div className="flex animate-fade-in items-start gap-2.5 pl-0.5 text-[13px]">
      <span className="flex h-5 w-5 items-center justify-center">
        <SparkIcon className="h-4 w-4 animate-breathe text-[var(--color-accent)]" />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="cp-shimmer font-medium">{label}…</span>
        {sub && <span className="mt-0.5 truncate text-[11px] text-[var(--color-ink-faint)]">{sub}</span>}
      </span>
    </div>
  );
}

/** Inline preview card for completed image-generation jobs: one thumbnail per
 * candidate, click enlarges into the lightbox. Bytes come through the
 * workspace file channel (the transcript event carries only paths), so a host
 * without file access degrades to the plain notice text. */
function MediaImageCard({ paths, width, height, label }: { paths: string[]; width?: number; height?: number; label: string }): React.ReactElement {
  const fetchImage = useContext(MediaImageFetchContext);
  /** null = still loading; array = fetch settled (entries missing when their
   * file is unreadable — the notice text below still lists every path). */
  const [images, setImages] = useState<Array<{
    path: string;
    mediaType: string;
    base64: string;
  }> | null>(fetchImage ? null : []);
  const [preview, setPreview] = useState<PreviewImage | null>(null);
  const pathsKey = paths.join("\n");

  useEffect(() => {
    if (!fetchImage) return;
    let live = true;
    setImages(null);
    void (async () => {
      const out: Array<{ path: string; mediaType: string; base64: string }> = [];
      for (const p of pathsKey.split("\n")) {
        const r = await fetchImage(p).catch(() => null);
        if (r) out.push({ path: p, mediaType: r.mediaType, base64: r.base64 });
      }
      if (live) setImages(out);
    })();
    return () => {
      live = false;
    };
  }, [fetchImage, pathsKey]);

  const dims = width !== undefined && height !== undefined ? `${width}x${height}` : undefined;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex flex-wrap gap-2">
        {images === null &&
          paths.map((p) => (
            <div
              key={p}
              className="flex h-32 w-32 items-center justify-center rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)]"
            >
              <SpinnerIcon className="h-4 w-4 text-[var(--color-accent)]" />
            </div>
          ))}
        {(images ?? []).map((img) => (
          <button
            key={img.path}
            type="button"
            title={img.path}
            onClick={() =>
              setPreview({
                name: img.path.split("/").pop() ?? img.path,
                mediaType: img.mediaType,
                base64: img.base64,
              })
            }
            className="overflow-hidden rounded-sm border border-[var(--color-edge)] transition-colors hover:border-[var(--color-ink-faint)]"
          >
            <img src={`data:${img.mediaType};base64,${img.base64}`} alt={img.path} className="h-32 w-32 object-cover sm:h-36 sm:w-36" />
          </button>
        ))}
      </div>
      <div className="text-[11px] text-[var(--color-ink-faint)]">
        {label} · {paths.length === 1 ? t("1 image") : t("{n} images").replace("{n}", String(paths.length))}
        {dims ? ` · ${dims}` : ""}
      </div>
      {preview && <ImageLightbox image={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}

const WEB_AUTH_RECOVERY_HINT = "Authentication failed — open Settings → Models to update your API key or sign in again, then retry.";

function localizedRecoveryHint(message: string, recoveryHint: string | undefined): string | undefined {
  const raw = recoveryHint ?? errorRecoveryCopy(message);
  if (!raw) return undefined;
  // The shared hint points at the TUI's /connect command; the web client has
  // no such command, so route the user to the provider settings instead.
  return t(raw.includes("/connect") ? WEB_AUTH_RECOVERY_HINT : raw);
}

function localizedSystemNoticeText(noticeKind: string, text: string): string {
  if (noticeKind === "unknown_context_window" && text.startsWith("Context window unknown for this model")) {
    return t(
      "Context window unknown for this model — automatic compaction is off. Set `contextWindow` in config (or pick a provider preset with window metadata) to enable it; manual /compact still works.",
    );
  }
  return text;
}

function SystemNotice({
  noticeKind,
  text: rawText,
  mediaKind,
  mediaPaths,
  mediaWidth,
  mediaHeight,
}: {
  noticeKind: string;
  text: string;
  mediaKind?: "image" | "video";
  mediaPaths?: string[];
  mediaWidth?: number;
  mediaHeight?: number;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const text = localizedSystemNoticeText(noticeKind, rawText);
  const lines = text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  const head = lines[0] ?? t("System notice");
  const label = t(noticeKind === "unknown_context_window" ? "Context window" : noticeKindLabel(noticeKind));
  const media =
    mediaKind === "image" && mediaPaths !== undefined && mediaPaths.length > 0 ? { paths: mediaPaths, width: mediaWidth, height: mediaHeight } : undefined;
  if (media) {
    return (
      <div>
        <MediaImageCard paths={media.paths} width={media.width} height={media.height} label={label} />
        <button type="button" onClick={() => setOpen((v) => !v)} className="w-full" aria-expanded={open}>
          <Divider icon={<CheckIcon className="h-3 w-3" />}>
            <span className="truncate">
              <span className="font-medium text-[var(--color-ink-dim)]">{label}</span>
              <span className="mx-1.5">·</span>
              {head}
            </span>
            <ChevronIcon open={open} className="h-3 w-3" />
          </Divider>
        </button>
        {open && (
          <pre className="mt-2 max-h-80 overflow-auto rounded-sm bg-[var(--color-surface-sunken)] p-3 font-sans text-[12px] leading-[1.55] whitespace-pre-wrap text-[var(--color-ink-dim)]">
            {text}
          </pre>
        )}
      </div>
    );
  }
  return (
    <div>
      <button type="button" onClick={() => setOpen((v) => !v)} className="w-full" aria-expanded={open}>
        <Divider icon={<CheckIcon className="h-3 w-3" />}>
          <span className="truncate">
            <span className="font-medium text-[var(--color-ink-dim)]">{label}</span>
            <span className="mx-1.5">·</span>
            {head}
          </span>
          <ChevronIcon open={open} className="h-3 w-3" />
        </Divider>
      </button>
      {open && (
        <pre className="mt-2 max-h-80 overflow-auto rounded-sm bg-[var(--color-surface-sunken)] p-3 font-sans text-[12px] leading-[1.55] whitespace-pre-wrap text-[var(--color-ink-dim)]">
          {text}
        </pre>
      )}
    </div>
  );
}

export function MiscRow({
  row,
  canRetry,
  onRetry,
}: {
  row: Extract<TurnPart, { kind: "row" }>["row"];
  canRetry: boolean;
  onRetry(): void;
}): React.ReactElement {
  switch (row.kind) {
    case "attempt": {
      const copy = attemptRowCopy(row.attempt);
      return <Divider icon={<RefreshIcon className="h-3 w-3" />}>{formatCopy(t(copy.template), copy.params)}</Divider>;
    }
    case "retry": {
      const copy = retryRowCopy(row.retry);
      return (
        <div className="flex animate-fade-in items-center gap-2 py-1 text-[12px] text-[var(--color-warn)]">
          <RefreshIcon className="h-3.5 w-3.5 shrink-0 animate-spin [animation-duration:2s]" />
          <span>{formatCopy(t(copy.template), copy.params)}</span>
        </div>
      );
    }
    case "error":
      return (
        <div className={`animate-fade-in py-1 text-[13px] ${row.recoverable ? "text-[var(--color-warn)]" : "text-[var(--color-remove)]"}`}>
          <div className="flex items-start gap-2">
            <AlertIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <div className="min-w-0 flex-1">
              <div className="font-medium">{t("Something went wrong")}</div>
              <div className="mt-0.5 break-words whitespace-pre-wrap opacity-90">{row.message}</div>
              {(() => {
                const hint = localizedRecoveryHint(row.message, row.recoveryHint);
                return hint ? <div className="mt-1 text-[12px] opacity-80">{hint}</div> : null;
              })()}
            </div>
            {canRetry && (
              <button type="button" onClick={onRetry} className="cp-btn-ghost shrink-0">
                <RefreshIcon className="h-3 w-3" />
                {t("Retry")}
              </button>
            )}
          </div>
        </div>
      );
    case "compaction":
      return <CompactionNote summary={row.summary} foldKind={row.foldKind} level={row.level} rungs={row.rungs} summaryFailure={row.summaryFailure} />;
    case "mode":
      return (
        <Divider icon={<SparkIcon className="h-3 w-3" />}>
          {t("Mode switched to")} {row.mode}
        </Divider>
      );
    case "system_notice":
      return (
        <SystemNotice
          noticeKind={row.noticeKind}
          text={row.text}
          mediaKind={row.mediaKind}
          mediaPaths={row.mediaPaths}
          mediaWidth={row.mediaWidth}
          mediaHeight={row.mediaHeight}
        />
      );
    case "browser_direct":
      return <BrowserDirectNote command={row.command} output={row.output} ok={row.ok} />;

    case "team":
      return <TeamNote team={row.team} />;
  }
}

function BrowserDirectNote({ command, output, ok }: { command: string; output: string; ok: boolean }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const lines = output
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  const cap = 8;
  const shown = open ? lines : lines.slice(0, cap);
  const hidden = Math.max(0, lines.length - shown.length);
  return (
    <div>
      <button type="button" onClick={() => setOpen((v) => !v)} className="w-full" aria-expanded={open}>
        <Divider icon={<CheckIcon className="h-3 w-3" />}>
          <span className="truncate">
            <span className="font-medium text-[var(--color-ink-dim)]">{t("Browser")}</span>
            <span className="mx-1.5">·</span>
            {command}
            {!ok ? <span className="ml-1.5 text-[var(--color-warn)]">{t("(failed)")}</span> : null}
          </span>
        </Divider>
      </button>
      {shown.length > 0 ? (
        <pre className="mx-2 mt-1 whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-[var(--color-ink-faint)]">
          {shown.join("\n")}
          {hidden > 0 ? `\n… ${t("{n} more lines").replace("{n}", String(hidden))}` : ""}
        </pre>
      ) : null}
    </div>
  );
}

export function Divider({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }): React.ReactElement {
  return (
    <div className="flex items-center gap-3 text-[11px] text-[var(--color-ink-faint)]">
      <div className="h-px flex-1 bg-[var(--color-edge-subtle)]" />
      <span className="flex min-w-0 items-center gap-1.5 truncate">
        {icon}
        {children}
      </span>
      <div className="h-px flex-1 bg-[var(--color-edge-subtle)]" />
    </div>
  );
}

export function CompactionNote({
  summary,
  foldKind,
  level,
  rungs,
  summaryFailure,
}: {
  summary: string;
  foldKind?: "summary" | "micro-fold";
  level?: "verbatim" | "fold" | "summarize" | "hard-trim";
  rungs?: Array<{ rung?: string; tokensBefore: number; tokensAfter: number }>;
  summaryFailure?: { outcome: "aborted" | "hard-trim-fallback" };
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  // micro-fold is a routine, lossless token prune (old large tool results
  // swapped for retrievable stubs) — present it quietly, not as a scary
  // "context compacted". A real summary compaction is lossy and keeps the
  // original wording.
  const microFold = foldKind === "micro-fold";
  const budgetReset = rungs?.some((rung) => "rung" in rung && rung.rung === "budget-reset") === true;
  const label = compactionTitle({
    ...(foldKind ? { foldKind } : {}),
    budgetReset,
  });
  const finalRung = rungs?.at(-1);
  const tokenTrend = finalRung && finalRung.tokensAfter < finalRung.tokensBefore ? `${finalRung.tokensBefore}→${finalRung.tokensAfter} tokens` : undefined;
  return (
    <div>
      <button type="button" onClick={() => setOpen((v) => !v)} className="w-full">
        <Divider icon={<LayersIcon className="h-3 w-3" />}>
          {t(label)}
          {level && level !== "verbatim" && (
            <span className="text-[var(--color-ink-faint)]">
              · {t("level")} {t(level)}
            </span>
          )}
          {(budgetReset || summaryFailure?.outcome === "hard-trim-fallback") && (
            <span className="text-[var(--color-warn)]">
              ·{" "}
              {budgetReset
                ? t(
                    compactionAnnotation({
                      kind: "budget-reset",
                      form: "short",
                    }),
                  )
                : t(
                    compactionAnnotation({
                      kind: "hard-trim-fallback",
                      form: "short",
                    }),
                  )}
            </span>
          )}
          {tokenTrend && <span className="text-[var(--color-ink-faint)]">· {tokenTrend}</span>}
          <ChevronIcon open={open} className="h-3 w-3" />
        </Divider>
      </button>
      {open && (
        <div className="mt-2 max-h-96 overflow-auto rounded-sm bg-[var(--color-surface-sunken)] p-3 text-[12px] text-[var(--color-ink-dim)]">
          {(budgetReset || summaryFailure?.outcome === "hard-trim-fallback") && (
            <div className="mb-2 rounded-sm border border-[var(--color-warn)]/30 bg-[var(--color-warn)]/10 px-2 py-1 text-[var(--color-warn)]">
              {budgetReset
                ? t("A zero-cost budget boundary was installed, so older context is outside this fresh window.")
                : t("The summary step failed, so older context was cut without a model-written handoff.")}
            </div>
          )}
          {microFold ? (
            <pre className="m-0 whitespace-pre-wrap font-sans text-[12px] leading-[1.55] text-[var(--color-ink-dim)]">{summary}</pre>
          ) : (
            <div className="cp-md text-[13px] leading-[1.55] text-[var(--color-ink-dim)] [&_.cp-md]:text-[13px]">
              <Markdown text={summary} final />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const TEAM_TONE: Record<TeamRow["kind"], string> = {
  assignment: "text-[var(--color-ink-dim)]",
  conclusion: "text-[var(--color-add)]",
  conflict: "text-[var(--color-remove)]",
  summary: "text-[var(--color-ink)]",
  status: "text-[var(--color-ink-dim)]",
  msg: "text-[var(--color-ink-dim)]",
};

export function TeamNote({ team }: { team: TeamRow }): React.ReactElement {
  const [open, setOpen] = useState(team.kind === "assignment" || team.kind === "conflict");
  return (
    <div className="rounded-sm border-l-2 border-[var(--color-edge)] bg-[var(--color-surface-raised)] px-3 py-2 text-[12px]">
      <button type="button" onClick={() => setOpen((v) => !v)} className={`flex w-full items-center gap-1.5 font-medium ${TEAM_TONE[team.kind]}`}>
        <UsersIcon className="h-3.5 w-3.5" />
        {team.from} → {team.to}
        <span className="cp-chip ml-1">{team.kind}</span>
        <ChevronIcon open={open} className="ml-auto h-3 w-3 text-[var(--color-ink-faint)]" />
      </button>
      {open && <div className="mt-1.5 whitespace-pre-wrap text-[var(--color-ink-dim)]">{team.text}</div>}
    </div>
  );
}

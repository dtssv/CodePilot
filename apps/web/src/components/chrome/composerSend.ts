import type { ComposerRef } from "../../state/composerRefs.js";
import { mergeRefsIntoPrompt } from "../../state/composerRefs.js";
import { filesFromList, readAttachment, splitAttachments, type PendingAttachment } from "../../state/attachments.js";
import { t } from "../../i18n.js";
import { rememberPrompt } from "../../state/promptHistory.js";
import type { ComposerProps } from "./Composer.js";

interface SendContext {
  sendingRef: React.MutableRefObject<boolean>;
  canSend: boolean;
  attachments: PendingAttachment[];
  refs: ComposerRef[];
  value: string;
  busy: boolean;
  onChange(v: string): void;
  setRefs(refs: ComposerRef[]): void;
  setAttachments(attachments: PendingAttachment[]): void;
  setAttachError(error: string | null): void;
  onSend: ComposerProps["onSend"];
  histIdxRef: React.MutableRefObject<number>;
}

export function attachReadFiles(
  files: File[],
  setAttachments: React.Dispatch<React.SetStateAction<PendingAttachment[]>>,
  setAttachError: React.Dispatch<React.SetStateAction<string | null>>,
): void {
  if (files.length === 0) return;
  setAttachError(null);
  void Promise.all(
    files.map((f) =>
      readAttachment(f).catch((err: unknown) => {
        setAttachError(`${f.name}: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }),
    ),
  ).then((read) => setAttachments((prev) => [...prev, ...read.filter((x): x is PendingAttachment => x !== null)]));
}

export function createDragHandlers(
  disabled: boolean,
  setDragging: (dragging: boolean) => void,
  addFiles: (files: File[]) => void,
): {
  onDragOver: (e: React.DragEvent<HTMLDivElement>) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent<HTMLDivElement>) => void;
} {
  return {
    onDragOver: (e) => {
      if (disabled || !e.dataTransfer.types.includes("Files")) return;
      e.preventDefault();
      setDragging(true);
    },
    onDragLeave: () => setDragging(false),
    onDrop: (e) => {
      setDragging(false);
      if (disabled) return;
      const files = filesFromList(e.dataTransfer.files);
      if (files.length === 0) return;
      e.preventDefault();
      addFiles(files);
    },
  };
}

export function dispatchSend(delivery: "auto" | "queue" | "steer", ctx: SendContext): void {
  if (ctx.sendingRef.current || !ctx.canSend) return;
  const pendingAttachments = ctx.attachments;
  const pendingRefs = ctx.refs;
  const { images, files } = splitAttachments(pendingAttachments);
  const fallback =
    images.length > 0 && files.length === 0
      ? t("See the attached image.")
      : files.length > 0
        ? t("See the attached file.")
        : pendingRefs.length > 0
          ? ""
          : t("See the attached image.");
  const text = mergeRefsIntoPrompt(ctx.value.trim() || fallback, pendingRefs);
  if (!text.trim() && images.length === 0 && files.length === 0) return;
  const resolvedDelivery = ctx.busy ? delivery : "auto";
  // Clear optimistically for snappy UX, but restore the draft if the
  // server rejects the send — otherwise the text is lost and a retype
  // often produces a duplicate once the first request actually lands.
  // Remember what the user typed (not the mention-expanded wire text) so a
  // recall round-trips through the same composer state it was written in.
  if (ctx.value.trim() !== "") rememberPrompt(ctx.value);
  ctx.histIdxRef.current = -1;
  ctx.onChange("");
  ctx.setRefs([]);
  ctx.setAttachments([]);
  ctx.setAttachError(null);
  ctx.sendingRef.current = true;
  void Promise.resolve(ctx.onSend(text, images.length > 0 ? images : undefined, files.length > 0 ? files : undefined, resolvedDelivery))
    .catch(() => {
      ctx.onChange(ctx.value);
      ctx.setRefs(pendingRefs);
      ctx.setAttachments(pendingAttachments);
    })
    .finally(() => {
      ctx.sendingRef.current = false;
    });
}

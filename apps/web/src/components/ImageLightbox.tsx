// Full-size preview for a composer image attachment.
//
// The 64px thumbnail cannot answer "is this the right screenshot?" — so a click
// opens the image at its natural size next to the metadata users check before
// sending: file name, pixel dimensions, format and payload size.

import { useEffect, useState } from "react";

import { t } from "../i18n.js";
import { base64Bytes, formatBytes, formatImageType } from "../state/images.js";
import { XIcon } from "./Icons.js";

export interface PreviewImage {
  name: string;
  mediaType: string;
  base64: string;
}

export function ImageLightbox({
  image,
  onClose,
}: {
  image: PreviewImage;
  onClose(): void;
}): React.ReactElement {
  const [dims, setDims] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const src = `data:${image.mediaType};base64,${image.base64}`;
  return (
    <div
      className="fixed inset-0 z-[70] flex flex-col items-center justify-center gap-3 bg-black/70 p-4 backdrop-blur-sm sm:p-8"
      onClick={onClose}
    >
      <button
        type="button"
        onClick={onClose}
        aria-label={t("Close")}
        title={t("Close")}
        className="cp-icon-btn absolute top-3 right-3 bg-[var(--color-surface)] text-[var(--color-ink-dim)] shadow"
      >
        <XIcon className="h-4 w-4" />
      </button>
      <img
        src={src}
        alt={image.name}
        onLoad={(e) => setDims({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
        onClick={(e) => e.stopPropagation()}
        className="max-h-[78vh] max-w-full rounded-xl border border-[var(--color-edge)] object-contain shadow-2xl"
      />
      <div
        onClick={(e) => e.stopPropagation()}
        className="max-w-full rounded-xl border border-[var(--color-edge)] bg-[var(--color-surface)] px-3 py-2 text-[11px] text-[var(--color-ink-dim)] shadow-lg"
      >
        <div className="truncate text-[12px] font-medium text-[var(--color-ink)]" title={image.name}>
          {image.name}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>
            <span className="text-[var(--color-ink-faint)]">{t("Dimensions")}</span>{" "}
            {dims ? `${dims.width} × ${dims.height}` : "…"}
          </span>
          <span>
            <span className="text-[var(--color-ink-faint)]">{t("Format")}</span>{" "}
            {formatImageType(image.mediaType)}
          </span>
          <span>
            <span className="text-[var(--color-ink-faint)]">{t("Size")}</span>{" "}
            {formatBytes(base64Bytes(image.base64))}
          </span>
        </div>
      </div>
    </div>
  );
}

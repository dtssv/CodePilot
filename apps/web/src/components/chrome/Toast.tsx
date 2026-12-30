import { useEffect } from "react";
import { t } from "../../i18n.js";

/** Self-dismissing toast for `state.notice`. */
export function Toast({ text, onDone }: { text?: string; onDone(): void }): React.ReactElement | null {
  useEffect(() => {
    if (!text) return;
    const id = setTimeout(onDone, text.includes("\n") ? 12000 : 4500);
    return () => clearTimeout(id);
  }, [text, onDone]);
  if (!text) return null;
  const multiline = text.includes("\n");
  return (
    <div className="pointer-events-none fixed inset-x-0 top-24 z-40 flex justify-center px-4">
      <div
        role="status"
        className={
          multiline
            ? "pointer-events-auto max-h-[45vh] w-full max-w-2xl animate-fade-in overflow-auto whitespace-pre-wrap rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface-raised)] px-4 py-3 text-left font-mono text-[12px] leading-5 text-[var(--color-ink-dim)] shadow-lg"
            : "pointer-events-auto max-w-lg animate-fade-in truncate rounded-sm border border-[var(--color-edge)] bg-[var(--color-surface-raised)] px-4 py-1.5 text-[12px] text-[var(--color-ink-dim)] shadow-lg"
        }
        title={text.includes("\n") ? t("Click to dismiss") : text}
        onClick={onDone}
      >
        {text}
      </div>
    </div>
  );
}

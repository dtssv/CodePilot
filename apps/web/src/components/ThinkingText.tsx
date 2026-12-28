import { useLayoutEffect, useRef } from "react";

/** Bounded, internally scrolling body for live/completed model reasoning.
 * The surrounding transcript keeps a fixed visual anchor instead of growing
 * with every reasoning delta; an active stream follows its own tail inside
 * the box while the whole screen stays put. */
export function ThinkingText({
  text,
  active,
  className = "",
  placeholder = "…",
}: {
  text: string;
  active: boolean;
  className?: string;
  placeholder?: string;
}): React.ReactElement {
  const bodyRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!active || text.length === 0) return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text, active]);
  const empty = text.length === 0;
  return (
    <div
      ref={bodyRef}
      data-thinking-scroll=""
      className={`overflow-y-auto overscroll-contain [scrollbar-gutter:stable] ${active ? "h-48 max-h-48" : "max-h-48"} ${className}`}
    >
      <div className="whitespace-pre-wrap break-words">{empty ? (active ? placeholder : "") : text}</div>
    </div>
  );
}

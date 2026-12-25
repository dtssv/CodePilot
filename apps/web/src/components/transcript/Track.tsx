// Track primitives: the spine row machinery every transcript row is built
// from. The vertical rule lives in the gutter and is continuous because rows
// stack edge-to-edge — there is no overlay line to drift out of alignment.
// Node marks sit on the rule: ◆ section starts, ├ tool rows, ╰ anchors,
// dashed amber for attention segments. Marks are SVG so box-drawing
// characters cannot drift off the spine.

import type React from "react";

export type TrackGlyph = "◆" | "├" | "╰" | "◇" | "▸";

function TrackMark({ glyph }: { glyph: TrackGlyph }): React.ReactElement {
  const stroke = {
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.25,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  return (
    <svg className="cp-track-mark" viewBox="0 0 12 12" aria-hidden="true">
      {glyph === "◆" ? <path d="M6 0.2 11.8 6 6 11.8 0.2 6Z" fill="currentColor" /> : null}
      {glyph === "◇" ? (
        <path d="M6 1.55 10.45 6 6 10.45 1.55 6Z" fill="none" stroke="currentColor" strokeWidth="1.2" />
      ) : null}
      {glyph === "├" ? (
        <path d="M6 6h4.8" {...stroke} strokeLinecap="butt" />
      ) : null}
      {glyph === "╰" ? <path d="M6 0.8v4.1c0 1.25.95 2.2 2.2 2.2H11" {...stroke} /> : null}
      {glyph === "▸" ? <path d="M4.1 2.3 9.3 6 4.1 9.7Z" fill="currentColor" /> : null}
    </svg>
  );
}

export function TrackGutter({
  glyph,
  tone,
  dash = false,
  signal = false,
  end = false,
  glyphTop,
  className,
  style,
}: {
  glyph?: TrackGlyph;
  tone?: "ink";
  dash?: boolean;
  signal?: boolean;
  end?: boolean;
  glyphTop?: number;
  className?: string;
  style?: React.CSSProperties;
}): React.ReactElement {
  return (
    <span
      className={`cp-track-gutter ${className ?? ""}`}
      aria-hidden="true"
      style={{
        ...(glyphTop !== undefined ? ({ "--glyph-top": `${glyphTop}px` } as React.CSSProperties) : {}),
        ...style,
      }}
      {...(dash ? { "data-dash": true } : {})}
      {...(signal ? { "data-signal": true } : {})}
      {...(glyph ? { "data-glyph": glyph } : {})}
      {...(tone ? { "data-glyph-tone": tone } : {})}
      {...(end ? { "data-cut": "bottom" } : {})}
    >
      {glyph ? <TrackMark glyph={glyph} /> : null}
    </span>
  );
}

export function TrackRow({
  glyph,
  tone,
  dash = false,
  signal = false,
  end = false,
  glyphTop,
  className,
  children,
}: {
  /** Node glyph centered on the rule. Omit for a plain continuation row. */
  glyph?: TrackGlyph;
  /** Glyph tone: default track color, "ink" for the stronger section start. */
  tone?: "ink";
  /** Dashed rule (idle gaps, attention segments). */
  dash?: boolean;
  /** Signal color — reserved for "your turn" segments (approvals, questions). */
  signal?: boolean;
  /** The rule terminates at this row's glyph (╰ anchors). */
  end?: boolean;
  /** Vertical offset of the node glyph in px — rows with tall first lines
   * (the question title) push the node down to the line's optical center. */
  glyphTop?: number;
  className?: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className={`cp-track-row ${className ?? ""}`}>
      <TrackGutter glyph={glyph} tone={tone} dash={dash} signal={signal} end={end} glyphTop={glyphTop} />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

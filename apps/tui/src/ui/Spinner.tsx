/**
 * Tiny self-contained spinner — no external dep, just a stateful counter.
 */
import React from "react";
import { Text } from "./safeText.js";
import { color as palette } from "./theme.js";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface SpinnerProps {
  /** Label shown after the spinner glyph. */
  label?: string;
  /** Override the color. */
  color?: string;
  /** Epoch ms the current phase started; appends a live elapsed counter. */
  since?: number;
  /** When the phase has run longer than this (ms) with no update, the spinner
   * shifts to the warning colour — a stalled run reads differently from a
   * healthy one. 0/undefined disables. */
  staleAfterMs?: number;
}

export function Spinner({ label, color = palette.accent, since, staleAfterMs }: SpinnerProps): React.ReactElement {
  const [idx, setIdx] = React.useState(0);
  React.useEffect(() => {
    const t = setInterval(() => setIdx((i) => (i + 1) % FRAMES.length), 80);
    return () => clearInterval(t);
  }, []);
  const elapsedMs = since !== undefined ? Date.now() - since : 0;
  const stale = staleAfterMs !== undefined && staleAfterMs > 0 && elapsedMs > staleAfterMs;
  const elapsed = since !== undefined ? ` · ${Math.max(0, Math.round(elapsedMs / 1000))}s` : "";
  return (
    <Text color={stale ? palette.warn : color}>
      {FRAMES[idx]} {label ?? ""}
      {elapsed}
    </Text>
  );
}

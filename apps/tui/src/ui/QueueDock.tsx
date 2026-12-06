/**
 * Queued follow-up prompts dock. Rendered above the composer while the
 * server-side queue is non-empty so a queued message is a visible, countable
 * object rather than a one-shot toast. Pure presentational: the parent owns
 * the queue (mirrored from core `followup` events) and the take-back action.
 */
import React from "react";
import { Box } from "ink";
import { Text } from "./safeText.js";
import { color, glyph, oneLine } from "./theme.js";
import type { FollowUpItem } from "@codepilot/core";

export interface QueueDockProps {
  items: readonly FollowUpItem[];
  /** Width available for preview text. */
  width?: number;
}

/** How many queue entries to print before folding the rest into a count. */
const MAX_ROWS = 3;

export function QueueDock({ items, width = 100 }: QueueDockProps): React.ReactElement | null {
  if (items.length === 0) return null;
  const shown = items.slice(0, MAX_ROWS);
  const hidden = items.length - shown.length;
  const previewWidth = Math.max(20, width - 8);
  return (
    <Box flexDirection="column" marginBottom={0}>
      <Text color={color.info} backgroundColor={color.surface} wrap="truncate-end">
        {`${glyph.bar} ${items.length} queued · ↑ take back · ⌃↵ inject into run`.padEnd(Math.max(20, width - 2))}
      </Text>
      {shown.map((item, i) => (
        <Text key={item.id} color={color.textMuted} backgroundColor={color.surface} wrap="truncate-end">
          {`${glyph.bar} ${i + 1}. ${oneLine(item.text, previewWidth)}`.padEnd(Math.max(20, width - 2))}
        </Text>
      ))}
      {hidden > 0 ? (
        <Text color={color.faint}>
          {glyph.bar}   … {hidden} more
        </Text>
      ) : null}
    </Box>
  );
}

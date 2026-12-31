/** Asks whether to trust a project, before a session loads any of its files. */

import { projectTrustCopy } from "@codepilot/ui-kit";
import { Box, useInput } from "ink";
import React from "react";
import { isEscape } from "./keys.js";
import { Text } from "./safeText.js";
import { brand, color, glyph, shortPath } from "./theme.js";

export type TrustAnswer = "trust" | "decline" | "exit";

export function TrustPrompt({ cwd, broad, onDecide }: { cwd: string; broad: boolean; onDecide: (answer: TrustAnswer) => void }): React.ReactElement {
  const copy = projectTrustCopy();
  const options: { answer: TrustAnswer; label: string; key: string }[] = [
    { answer: "trust", label: copy.trust, key: "y" },
    { answer: "decline", label: copy.decline, key: "n" },
    { answer: "exit", label: copy.exit, key: "q" },
  ];
  const [idx, setIdx] = React.useState(0);
  useInput((ch, key) => {
    if (key.upArrow) setIdx((i) => (i + options.length - 1) % options.length);
    else if (key.downArrow || key.tab) setIdx((i) => (i + 1) % options.length);
    else if (key.return) onDecide(options[idx]!.answer);
    else if (isEscape(ch, key) || (key.ctrl && ch === "c")) onDecide("exit");
    else {
      const chosen = options.find((option, i) => ch === String(i + 1) || ch.toLowerCase() === option.key);
      if (chosen) onDecide(chosen.answer);
    }
  });
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={color.warn} paddingX={2} marginY={1}>
      <Text bold>
        <Text color={brand[0]}>{glyph.logo} </Text>
        {copy.question}
      </Text>
      <Box marginTop={1}>
        <Text color={color.accent} bold>
          {shortPath(cwd)}
        </Text>
      </Box>
      <Box marginTop={1} flexDirection="column">
        <Text>{copy.explanation}</Text>
        {broad ? (
          <Text color={color.warn}>
            {glyph.warn} {copy.broadFolder}
          </Text>
        ) : null}
      </Box>
      <Box marginTop={1} flexDirection="column">
        {options.map(({ answer, label }, i) => (
          <Text key={answer} color={i === idx ? color.accent : undefined} bold={i === idx}>
            {i === idx ? "❯ " : "  "}
            {i + 1}. {label}
          </Text>
        ))}
      </Box>
      <Box marginTop={1}>
        <Text color={color.faint}>
          ↑↓ select {glyph.dot} ↵ confirm {glyph.dot} esc exit
        </Text>
      </Box>
    </Box>
  );
}

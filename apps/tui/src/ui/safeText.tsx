// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching ANSI/control bytes is intentional
/**
 * Terminal-output sanitization choke point. Everything the transcript renders
 * is potentially attacker-influenced (file contents, command output, web pages,
 * model text steered by injected instructions), and Ink passes escape sequences
 * inside text children straight to the terminal — OSC 52 clipboard writes, OSC 8
 * link spoofing, cursor manipulation faking UI. This module's `Text` is a drop-in
 * replacement for Ink's that strips the entire control grammar from string
 * children recursively, so no render site can forget.
 */
import React from "react";
import { Text as InkText } from "ink";

// C0 controls except \t \n, DEL, and C1 controls. ESC is included and gets
// sequence-aware handling below; the rest are dropped outright.
const NEEDS_SANITIZE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** Strip terminal control sequences and control characters, keeping \t and \n. */
export function sanitizeTerminal(s: string): string {
  if (!NEEDS_SANITIZE.test(s)) return s;
  let out = "";
  let spanStart = -1;
  let i = 0;
  const n = s.length;
  const flush = (end: number) => {
    if (spanStart >= 0 && end > spanStart) out += s.slice(spanStart, end);
    spanStart = -1;
  };
  while (i < n) {
    const code = s.charCodeAt(i);
    if (code === 0x1b) {
      flush(i);
      const next = i + 1 < n ? s.charCodeAt(i + 1) : -1;
      if (next === 0x5b) {
        // CSI: parameters/intermediates then final byte 0x40-0x7e.
        let j = i + 2;
        while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x3f) j++;
        if (j < n && s.charCodeAt(j) >= 0x40 && s.charCodeAt(j) <= 0x7e) j++;
        i = j;
      } else if (next === 0x50 || next === 0x5d || next === 0x5e || next === 0x58 || next === 0x5f) {
        // DCS/OSC/PM/SOS/APC: payload until BEL or ST, unterminated consumes all.
        let j = i + 2;
        while (j < n) {
          const c = s.charCodeAt(j);
          if (c === 0x07) {
            j++;
            break;
          }
          if (c === 0x1b && j + 1 < n && s.charCodeAt(j + 1) === 0x5c) {
            j += 2;
            break;
          }
          j++;
        }
        i = j;
      } else if (next >= 0x20 && next <= 0x2f) {
        // Escape sequence with intermediates then one final byte.
        let j = i + 1;
        while (j < n && s.charCodeAt(j) >= 0x20 && s.charCodeAt(j) <= 0x2f) j++;
        if (j < n && s.charCodeAt(j) >= 0x30 && s.charCodeAt(j) <= 0x7e) j++;
        i = j;
      } else if (next >= 0x30 && next <= 0x7e) {
        i += 2; // two-byte escape (RIS, charset selects, DECKPAM, ...)
      } else {
        i += 1; // lone ESC: drop only the escape byte
      }
    } else if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f ||
      (code >= 0x80 && code <= 0x9f)
    ) {
      flush(i);
      i += 1;
    } else {
      if (spanStart < 0) spanStart = i;
      i += code > 0xffff ? 2 : 1;
    }
  }
  flush(n);
  return out;
}

function sanitizeChildren(children: React.ReactNode): React.ReactNode {
  return React.Children.map(children, (child) => {
    if (typeof child === "string") return sanitizeTerminal(child);
    if (React.isValidElement(child)) {
      const kids = (child.props as { children?: React.ReactNode }).children;
      if (kids !== undefined) {
        return React.cloneElement(child, undefined, sanitizeChildren(kids));
      }
    }
    return child;
  });
}

/** Ink `Text` with terminal-control sanitization applied to all string children. */
export function Text(props: React.ComponentProps<typeof InkText>): React.ReactElement {
  const { children, ...rest } = props;
  return <InkText {...rest}>{sanitizeChildren(children)}</InkText>;
}

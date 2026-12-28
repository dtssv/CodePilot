// biome-ignore-all lint/suspicious/noArrayIndexKey: positional rendered rows have no stable id; index preserves display order
// Minimal Markdown renderer for assistant messages. No parser dependency:
// a small hand-rolled renderer keeps the bundle tiny and unknown syntax renders
// as plain text. Supports fenced code, headings, lists (incl. task), blockquotes,
// GFM tables, hr, inline code/bold/italic/strike/links. Raw HTML is escaped by
// React — never interpreted.

import { parseMarkdownBlocks } from "@codepilot/ui-kit";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { t } from "../i18n.js";
import { looksLikeWorkspacePath, parseReference } from "../state/paths.js";
import { splitThinking } from "../state/stripThinking.js";
import { HighlightedCode } from "./HighlightedCode.js";
import { CheckIcon, ChevronIcon, CopyIcon } from "./Icons.js";
import { ThinkingText } from "./ThinkingText.js";
import { useProvenPath } from "./transcript/useProvenPath.js";

/** Inline-code path reference whose clickability is EARNED, not syntactic.
 * Renders as plain code until the resolve oracle proves the path exists —
 * a rendered link must never lead to ENOENT. When the host provides no
 * resolver the reference degrades to the legacy optimistic link rather than
 * losing preview entirely. */
function PathRef({ code, onOpenPath }: { code: string; onOpenPath: (path: string) => void }): React.ReactElement {
  const proven = useProvenPath(code);

  const plain = <code className="rounded-sm bg-[var(--color-surface-sunken)] px-1.5 py-0.5 font-mono text-[0.86em] text-[var(--color-ink-dim)]">{code}</code>;
  if (proven.state === "proven") {
    // Open the RESOLVED path but carry over any `:line[:col]` anchor from the
    // original reference — resolution strips it, and the preview's scroll
    // target depends on it.
    const anchor = code.slice(parseReference(code).path.length);
    return (
      <button
        type="button"
        title={t("Preview")}
        onClick={() => onOpenPath(proven.path + anchor)}
        className="rounded-sm bg-[var(--color-surface-sunken)] px-1.5 py-0.5 font-mono text-[0.86em] text-[var(--color-ink-dim)] underline-offset-2 hover:underline"
      >
        {code}
      </button>
    );
  }
  if (proven.state === "no-oracle") {
    return (
      <button
        type="button"
        title={t("Preview")}
        onClick={() => onOpenPath(code)}
        className="rounded-sm bg-[var(--color-surface-sunken)] px-1.5 py-0.5 font-mono text-[0.86em] text-[var(--color-ink-dim)] underline-offset-2 hover:underline"
      >
        {code}
      </button>
    );
  }
  return plain;
}

export function Markdown({
  text,
  onOpenPath,
  onInsertCode,
  final,
}: {
  text: string;
  onOpenPath?: (path: string) => void;
  onInsertCode?: (text: string) => boolean;
  final?: boolean;
}): React.ReactElement {
  const segments = useMemo(() => splitThinking(text, { final }), [text, final]);
  if (segments.length === 0) {
    return <div className="cp-md text-[13px] leading-[1.7] text-[var(--color-ink-faint)]" />;
  }
  return (
    <div className="cp-md space-y-2.5 text-[13px] leading-[1.7] break-words text-[var(--color-ink)]">
      {segments.map((seg, i) =>
        seg.kind === "think" ? (
          <ThinkingFold key={i} text={seg.text} incomplete={seg.incomplete} />
        ) : (
          <MarkdownBody key={i} text={seg.text} onOpenPath={onOpenPath} onInsertCode={onInsertCode} />
        ),
      )}
    </div>
  );
}

function MarkdownBody({
  text,
  onOpenPath,
  onInsertCode,
}: {
  text: string;
  onOpenPath?: (path: string) => void;
  onInsertCode?: (text: string) => boolean;
}): React.ReactElement | null {
  const blocks = useMemo(() => parseBlocks(text), [text]);
  if (blocks.length === 0) return null;
  return <>{blocks.map((b, i) => renderBlock(b, i, onOpenPath, onInsertCode))}</>;
}

/** Collapsed by default; click to reveal model chain-of-thought. */
function ThinkingFold({ text, incomplete }: { text: string; incomplete?: boolean }): React.ReactElement {
  const [open, setOpen] = useState(!!incomplete);
  const wasIncomplete = useRef(!!incomplete);
  useEffect(() => {
    if (incomplete) {
      setOpen(true);
    } else if (wasIncomplete.current) {
      setOpen(false);
    }
    wasIncomplete.current = !!incomplete;
  }, [incomplete]);

  const label = incomplete ? t("Thinking") : t("Thought");
  return (
    <div className="my-0.5">
      <button
        type="button"
        aria-expanded={open}
        title={open ? t("Hide thinking") : t("Show thinking")}
        onClick={() => setOpen((v) => !v)}
        className="group/think inline-flex items-center gap-1 py-0.5 text-[13px] text-[var(--color-ink-faint)] transition-colors hover:text-[var(--color-ink-dim)]"
      >
        <span className={incomplete ? "animate-pulse" : undefined}>{label}</span>
        <ChevronIcon open={open} className="h-3 w-3 shrink-0 opacity-50" />
      </button>
      {open && <ThinkingText text={text.trim()} active={incomplete === true} className="mt-1 text-[13px] leading-[1.65] text-[var(--color-ink-faint)]" />}
    </div>
  );
}

// ----- block model -----------------------------------------------------------

type Align = "left" | "center" | "right" | undefined;

export type Block =
  | { kind: "code"; lang?: string; lines: string[] }
  | { kind: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | {
      kind: "list";
      ordered: boolean;
      start: number;
      items: Array<{ text: string; task?: boolean; done?: boolean }>;
    }
  | { kind: "quote"; text: string }
  | { kind: "table"; header: string[]; align: Align[]; rows: string[][] }
  | { kind: "rule" }
  | { kind: "para"; text: string };

/**
 * Collect a fenced code block. Per CommonMark, the block ends at the FIRST line
 * that is a *bare* closing fence — backticks >= the opening count and NO info
 * string. A fence line that carries an info string (```python) inside the body
 * is content, not a nested open: fences do not nest at the same length. This
 * matters because models routinely emit a code block whose body contains
 * ```lang lines (e.g. pasting markdown-about-markdown, or a command that echoes
 * a fence); treating those as nested opens made the real closer never match, so
 * every following heading/table/paragraph was swallowed into one giant code
 * block. Closing on the first bare fence keeps the rest of the message intact.
 */

export function parseBlocks(src: string): Block[] {
  const canonical = parseMarkdownBlocks(src);
  const blocks: Block[] = [];
  for (const b of canonical) {
    switch (b.kind) {
      case "code":
        blocks.push({
          kind: "code",
          ...(b.lang ? { lang: b.lang } : {}),
          lines: b.lines,
        });
        break;
      case "heading":
        blocks.push({
          kind: "heading",
          level: Math.min(4, b.level) as 1 | 2 | 3 | 4,
          text: b.text.replace(/\s+#+\s*$/, ""),
        });
        break;
      case "list":
        blocks.push({
          kind: "list",
          ordered: b.ordered,
          start: b.start,
          items: b.items,
        });
        break;
      case "quote":
        blocks.push({ kind: "quote", text: b.text });
        break;
      case "table":
        blocks.push({
          kind: "table",
          header: b.header,
          align: b.align,
          rows: b.rows,
        });
        break;
      case "rule":
        blocks.push({ kind: "rule" });
        break;
      case "blank":
        break;
      case "para":
        blocks.push({ kind: "para", text: b.lines.join("\n") });
        break;
    }
  }
  return normalizeSectionNumbers(blocks);
}
/**
 * Display-only: restart numbering under each heading. Models often emit a
 * global `1…N` across `##` sections (and `**7. title**` fake lists) — browsers
 * then show continuous counters under every heading. Source digits stay in the
 * raw message; we only rewrite the block model used for render.
 *
 * - Ordered lists: after a heading, force `start` so the section counts from 1.
 * - Bold-number paras (`**12. …**`): renumber from 1 within the section.
 * Without a preceding heading, source `start` / bold digits are left alone
 * (preserves intentional `2. CURRENT STATE` mid-document lists).
 */
export function normalizeSectionNumbers(blocks: Block[]): Block[] {
  let olNext: number | null = null;
  let boldNext = 0;
  let seenHeading = false;
  return blocks.map((b) => {
    if (b.kind === "heading") {
      olNext = 1;
      boldNext = 0;
      seenHeading = true;
      return b;
    }
    if (b.kind === "list" && b.ordered && olNext !== null) {
      const start = olNext;
      olNext = start + b.items.length;
      return start === b.start ? b : { ...b, start };
    }
    if (b.kind === "para" && seenHeading) {
      // Renumber every `**N.` line (paras may merge adjacent bold titles when
      // the model omits a blank line between them).
      let changed = false;
      const next = b.text
        .split("\n")
        .map((line) => {
          if (!/^\*\*\d+\.\s+/.test(line)) return line;
          boldNext++;
          changed = true;
          return line.replace(/^\*\*\d+\.\s+/, `**${boldNext}. `);
        })
        .join("\n");
      return changed ? { ...b, text: next } : b;
    }
    return b;
  });
}

// ----- rendering -------------------------------------------------------------

const HEADING_SIZE = ["text-[20px]", "text-[15px]", "text-[15px]", "text-[13px]"];

function renderBlock(b: Block, i: number, onOpenPath?: (path: string) => void, onInsertCode?: (text: string) => boolean): ReactNode {
  switch (b.kind) {
    case "code":
      return <CodeBlock key={i} lang={b.lang} code={b.lines.join("\n")} onInsertCode={onInsertCode} />;
    case "heading":
      return (
        <div key={i} className={`${HEADING_SIZE[b.level - 1]} pt-1 font-semibold tracking-tight text-[var(--color-ink)]`}>
          {inline(b.text, onOpenPath)}
        </div>
      );
    case "list": {
      const items = b.items.map((it, j) => (
        <li key={j} className={it.task ? "flex list-none items-start gap-2 -ml-5" : "pl-0.5"}>
          {it.task && (
            <span
              className={`mt-[5px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border ${
                it.done ? "border-[var(--color-add)] bg-[var(--color-add)] text-white" : "border-[var(--color-edge)]"
              }`}
            >
              {it.done && <CheckIcon className="h-2.5 w-2.5" />}
            </span>
          )}
          <span className={it.done ? "text-[var(--color-ink-faint)] line-through" : undefined}>{inline(it.text, onOpenPath)}</span>
        </li>
      ));
      return b.ordered ? (
        <ol key={i} start={b.start} className="ml-5 list-decimal space-y-1 marker:text-[var(--color-ink-faint)]">
          {items}
        </ol>
      ) : (
        <ul key={i} className="ml-5 list-disc space-y-1 marker:text-[var(--color-ink-faint)]">
          {items}
        </ul>
      );
    }
    case "quote":
      return (
        <blockquote key={i} className="border-l-[3px] border-[var(--color-edge)] pl-3 whitespace-pre-wrap text-[var(--color-ink-dim)]">
          {inline(b.text, onOpenPath)}
        </blockquote>
      );
    case "table":
      return (
        <div key={i} className="overflow-x-auto rounded-sm border border-[var(--color-edge-subtle)]">
          <table className="w-full border-collapse text-[13px]">
            <thead className="bg-[var(--color-surface-sunken)]">
              <tr>
                {b.header.map((h, j) => (
                  <th
                    key={j}
                    style={{ textAlign: b.align[j] ?? "left" }}
                    className="border-b border-[var(--color-edge-subtle)] px-3 py-1.5 font-semibold text-[var(--color-ink)]"
                  >
                    {inline(h, onOpenPath)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((r, ri) => (
                <tr key={ri} className="border-b border-[var(--color-edge-subtle)] last:border-b-0">
                  {b.header.map((_, j) => (
                    <td key={j} style={{ textAlign: b.align[j] ?? "left" }} className="px-3 py-1.5 align-top text-[var(--color-ink-dim)]">
                      {inline(r[j] ?? "", onOpenPath)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "rule":
      return <hr key={i} className="border-[var(--color-edge-subtle)]" />;
    case "para":
      return (
        <p key={i} className="whitespace-pre-wrap">
          {inline(b.text, onOpenPath)}
        </p>
      );
  }
}

function CodeBlock({ lang, code, onInsertCode }: { lang?: string; code: string; onInsertCode?: (text: string) => boolean }): React.ReactElement {
  const [copied, setCopied] = useState(false);
  const [inserted, setInserted] = useState(false);
  return (
    <div className="group/code overflow-hidden rounded-sm border border-[var(--color-edge-subtle)] bg-[var(--color-surface-sunken)]">
      <div className="flex items-center gap-1 px-3 pt-1.5 pb-0.5">
        <span className="font-mono text-[11px] tracking-wide text-[var(--color-ink-faint)] lowercase">{lang || "text"}</span>
        {onInsertCode && (
          <button
            type="button"
            onClick={() => {
              if (onInsertCode(code)) {
                setInserted(true);
                setTimeout(() => setInserted(false), 1200);
              }
            }}
            className="ml-auto flex items-center gap-1 rounded-sm px-1 text-[11px] text-[var(--color-ink-faint)] opacity-0 transition-opacity group-hover/code:opacity-100 hover:text-[var(--color-ink)]"
            title={t("Insert at cursor")}
          >
            {inserted ? <CheckIcon className="h-3 w-3" /> : t("Insert")}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(code).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            });
          }}
          className={`flex items-center gap-1 rounded-sm px-1 text-[11px] text-[var(--color-ink-faint)] opacity-0 transition-opacity group-hover/code:opacity-100 hover:text-[var(--color-ink)] ${onInsertCode ? "" : "ml-auto"}`}
          title="Copy"
        >
          {copied ? <CheckIcon className="h-3 w-3" /> : <CopyIcon className="h-3 w-3" />}
        </button>
      </div>
      <HighlightedCode
        code={code}
        lang={lang}
        className="overflow-x-auto p-3 text-[12px] leading-5 [&>pre]:m-0 [&>pre]:whitespace-pre"
        preClassName="overflow-x-auto p-3 font-mono text-[12px] leading-5 text-[var(--color-ink)]"
      />
    </div>
  );
}

/**
 * Inline pass: `code`, **bold**, *italic*, ~~strike~~, [links](url). A
 * left-to-right regex alternation; anything unmatched is plain text (escaped
 * by React). Bold/italic/link text is parsed recursively so `**a `b`**` works.
 */
const INLINE_RE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(~~[^~\n]+~~)|(\[[^\]\n]+\]\((?:https?:\/\/|mailto:)[^)\s]+\))|(\*[^*\n]+\*)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;

function inline(text: string, onOpenPath?: (path: string) => void): ReactNode {
  if (!/[*`_~[]|https?:/.test(text)) return text;
  const out: ReactNode[] = [];
  let last = 0;
  let k = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    const part = m[0];
    const at = m.index ?? 0;
    if (at > last) out.push(<Fragment key={k++}>{text.slice(last, at)}</Fragment>);
    last = at + part.length;
    if (m[1]) {
      const code = part.slice(1, -1);
      if (onOpenPath && looksLikeWorkspacePath(code)) {
        out.push(<PathRef key={k++} code={code} onOpenPath={onOpenPath} />);
      } else {
        out.push(
          <code key={k++} className="rounded-sm bg-[var(--color-surface-sunken)] px-1.5 py-0.5 font-mono text-[0.86em] text-[var(--color-ink-dim)]">
            {code}
          </code>,
        );
      }
    } else if (m[2] || m[3]) {
      out.push(
        <strong key={k++} className="font-semibold">
          {inline(part.slice(2, -2), onOpenPath)}
        </strong>,
      );
    } else if (m[4]) {
      out.push(
        <del key={k++} className="text-[var(--color-ink-faint)]">
          {inline(part.slice(2, -2), onOpenPath)}
        </del>,
      );
    } else if (m[5]) {
      const mm = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      out.push(
        <Link key={k++} href={mm?.[2] ?? "#"}>
          {inline(mm?.[1] ?? part, onOpenPath)}
        </Link>,
      );
    } else if (m[6]) {
      out.push(<em key={k++}>{inline(part.slice(1, -1), onOpenPath)}</em>);
    } else if (m[7]) {
      out.push(
        <Link key={k++} href={part}>
          {part}
        </Link>,
      );
    }
  }
  if (last < text.length) out.push(<Fragment key={k++}>{text.slice(last)}</Fragment>);
  return <Fragment>{out}</Fragment>;
}

function Link({ href, children }: { href: string; children: ReactNode }): React.ReactElement {
  const openInApp = (e: React.MouseEvent): void => {
    // In the desktop app, open http(s) links in the in-app browser panel
    // instead of spawning an external browser. Other surfaces fall through to
    // the default target="_blank".
    const opener = typeof window !== "undefined" ? window.__codepilotOpenBrowser : undefined;
    if (opener && /^https?:\/\//i.test(href)) {
      e.preventDefault();
      opener(href);
    }
  };
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      onClick={openInApp}
      className="text-[var(--color-ink)] underline decoration-[var(--color-edge)] underline-offset-2 hover:decoration-[var(--color-ink-dim)]"
    >
      {children}
    </a>
  );
}

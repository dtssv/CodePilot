import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { highlightCode, resolveLang } from "../state/highlighter.js";

/**
 * Render `code` with Shiki syntax highlighting, falling back to a plain <pre>
 * while loading or when the language is unsupported. Highlighting runs
 * asynchronously; a stale result is cleared when inputs change.
 */
export function HighlightedCode({
  code,
  lang,
  className = "",
  preClassName = "",
  startLine,
  scrollRootRef,
}: {
  code: string;
  lang?: string;
  /** Applied to the wrapper that holds Shiki's <pre>. */
  className?: string;
  /** Applied to the plain-text fallback <pre>. */
  preClassName?: string;
  /** 1-based line to bring into view after render (e.g. from `path:line`). */
  startLine?: number | undefined;
  /** Scroll container for line anchoring; defaults to the nearest scrollable ancestor. */
  scrollRootRef?: React.RefObject<HTMLElement | null> | undefined;
}): React.ReactElement {
  const rootRef = useRef<HTMLElement | null>(null);
  const setRoot = useCallback((el: HTMLElement | null) => {
    rootRef.current = el;
  }, []);
  const [html, setHtml] = useState<string | null>(null);
  useEffect(() => {
    if (resolveLang(lang) === null) {
      setHtml(null);
      return;
    }
    let cancelled = false;
    void highlightCode(code, lang).then((out) => {
      if (!cancelled) setHtml(out);
    });
    return () => {
      cancelled = true;
    };
  }, [code, lang]);

  useLayoutEffect(() => {
    // html/code are scroll triggers: rerun after Shiki swaps in highlighted
    // HTML or after a new source document replaces the fallback lines.
    void html;
    void code;
    const root = rootRef.current;
    if (!root) return;
    for (const el of root.querySelectorAll<HTMLElement>(".cp-target-line")) {
      el.classList.remove("cp-target-line");
    }
    if (startLine === undefined || startLine < 1) return;
    const lines = root.querySelectorAll<HTMLElement>(".line, [data-line]");
    if (lines.length === 0) return;
    const target = lines[Math.min(startLine, lines.length) - 1];
    if (!target) return;
    target.classList.add("cp-target-line");
    const scrollRoot = scrollRootRef?.current ?? root.closest<HTMLElement>("[data-preview-scroll]");
    if (!scrollRoot) {
      target.scrollIntoView({ block: "center" });
      return;
    }
    const top = target.getBoundingClientRect().top - scrollRoot.getBoundingClientRect().top + scrollRoot.scrollTop;
    scrollRoot.scrollTop = Math.max(0, top - 72);
  }, [html, code, startLine, scrollRootRef]);

  if (html) {
    return (
      <div
        ref={setRoot}
        className={`cp-code ${className}`}
        // Shiki emits only <pre>/<code>/<span> with escaped text and inline
        // token styles — see state/highlighter.ts for the CSP/safety rationale.
        // biome-ignore lint/security/noDangerouslySetInnerHtml: trusted Shiki HTML
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }
  return (
    <pre ref={setRoot} className={preClassName}>
      <code>
        {code.split("\n").map((line, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: plain fallback source lines are positional
          <span key={i} data-line={i + 1} className="block min-h-[1.25em]">
            {line || "\u00a0"}
          </span>
        ))}
      </code>
    </pre>
  );
}

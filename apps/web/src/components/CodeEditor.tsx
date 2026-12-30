// CodeMirror-backed file editor for the workspace panel.
//
// Lazy-loaded (see WorkspacePanel) so CodeMirror only loads when a file is
// opened, keeping the base chunk small for the common chat-only flow. Provides
// syntax highlighting, line numbers, in-editor search (Ctrl/⌘F) and theme
// that follows the app's light/dark palette.
//
// Built directly on the CodeMirror packages instead of @uiw/react-codemirror's
// `basicSetup`: that helper statically pulls autocomplete/lint even when its
// options disable them.

import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { EditorState, StateEffect, type Extension } from "@codemirror/state";
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import { githubDark, githubLight } from "@uiw/codemirror-theme-github";
import { useEffect, useMemo, useRef, useState } from "react";

/** Load only the language grammar needed by this file's extension. */
async function loadLanguageFor(path: string): Promise<Extension | null> {
  const base = path.split(/[/\\]/).pop() ?? path;
  const ext = base.includes(".") ? base.slice(base.lastIndexOf(".") + 1).toLowerCase() : "";
  switch (ext) {
    case "js":
    case "mjs":
    case "cjs":
      return (await import("@codemirror/lang-javascript")).javascript();
    case "jsx":
      return (await import("@codemirror/lang-javascript")).javascript({ jsx: true });
    case "ts":
    case "mts":
    case "cts":
      return (await import("@codemirror/lang-javascript")).javascript({ typescript: true });
    case "tsx":
      return (await import("@codemirror/lang-javascript")).javascript({ jsx: true, typescript: true });
    case "py":
    case "pyi":
      return (await import("@codemirror/lang-python")).python();
    case "go":
      return (await import("@codemirror/lang-go")).go();
    case "rs":
      return (await import("@codemirror/lang-rust")).rust();
    case "java":
      return (await import("@codemirror/lang-java")).java();
    case "json":
    case "jsonc":
      return (await import("@codemirror/lang-json")).json();
    case "yaml":
    case "yml":
      return (await import("@codemirror/lang-yaml")).yaml();
    case "sql":
      return (await import("@codemirror/lang-sql")).sql();
    case "html":
    case "htm":
    case "xml":
      return (await import("@codemirror/lang-html")).html();
    case "css":
      return (await import("@codemirror/lang-css")).css();
    case "md":
    case "markdown":
      return (await import("@codemirror/lang-markdown")).markdown();
    default:
      return null;
  }
}

const EDITOR_THEME = EditorView.theme({
  "&": { height: "100%" },
  ".cm-scroller": { overflow: "auto" },
});

function editorExtensions(opts: {
  dark: boolean;
  readOnly: boolean;
  language: Extension | null;
  onChangeRef: { current: (next: string) => void };
  applyingExternalRef: { current: boolean };
}): Extension[] {
  const { dark, readOnly, language, onChangeRef, applyingExternalRef } = opts;
  return [
    lineNumbers(),
    ...(readOnly ? [] : [highlightActiveLineGutter(), highlightActiveLine()]),
    highlightSpecialChars(),
    history(),
    foldGutter(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
    bracketMatching(),
    closeBrackets(),
    rectangularSelection(),
    highlightSelectionMatches(),
    search({ top: true }),
    EditorView.lineWrapping,
    keymap.of([indentWithTab, ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap]),
    dark ? githubDark : githubLight,
    EDITOR_THEME,
    EditorView.editable.of(!readOnly),
    EditorState.readOnly.of(readOnly),
    EditorView.updateListener.of((update) => {
      if (!update.docChanged || readOnly || applyingExternalRef.current) return;
      onChangeRef.current(update.state.doc.toString());
    }),
    ...(language ? [language] : []),
  ];
}

export function CodeEditor({
  path,
  value,
  readOnly,
  dark,
  onChange,
  line,
}: {
  path: string;
  value: string;
  readOnly: boolean;
  dark: boolean;
  onChange(next: string): void;
  /** 1-based line to reveal after load/open (search results, transcript refs). */
  line?: number | undefined;
}): React.ReactElement {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const lastAnchorRef = useRef("");
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const applyingExternalRef = useRef(false);
  const [languageExt, setLanguageExt] = useState<Extension | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLanguageExt(null);
    void loadLanguageFor(path).then(
      (ext) => {
        if (!cancelled) setLanguageExt(ext);
      },
      () => {
        if (!cancelled) setLanguageExt(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [path]);

  const extensions = useMemo(
    () => editorExtensions({ dark, readOnly, language: languageExt, onChangeRef, applyingExternalRef }),
    [dark, readOnly, languageExt],
  );

  // Mount once; later prop changes are applied by the effects below.
  // biome-ignore lint/correctness/useExhaustiveDependencies: initial state only
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = new EditorView({
      state: EditorState.create({ doc: value, extensions }),
      parent: host,
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: StateEffect.reconfigure.of(extensions) });
  }, [extensions]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    applyingExternalRef.current = true;
    try {
      view.dispatch({ changes: { from: 0, to: current.length, insert: value } });
    } finally {
      applyingExternalRef.current = false;
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const anchorKey = `${path}\0${line ?? ""}`;
    if (lastAnchorRef.current === anchorKey) return;
    lastAnchorRef.current = anchorKey;
    if (line === undefined || line < 1) {
      view.dispatch({
        selection: { anchor: 0 },
        effects: EditorView.scrollIntoView(0, { y: "start" }),
      });
      return;
    }
    const clamped = Math.min(line, view.state.doc.lines);
    const info = view.state.doc.line(clamped);
    view.dispatch({
      selection: { anchor: info.from },
      effects: EditorView.scrollIntoView(info.from, { y: "center" }),
    });
    // Follow path/line transitions only; typing changes `value`, and re-running
    // this effect on every keystroke would yank the caret back to the anchor.
  }, [line, path]);

  return <div ref={hostRef} className="h-full" style={{ height: "100%", fontSize: "12px" }} />;
}

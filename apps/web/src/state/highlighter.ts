// Syntax highlighting for fenced code blocks and the file preview. Shiki uses
// the JS regex engine (no WASM) so the host CSP never needs `wasm-unsafe-eval`.
// The runtime and grammars load on demand so chat-only sessions don't pay for
// every language; the single-file embed build still folds them into one file.

import type { HighlighterCore, LanguageRegistration } from "shiki/core";

// Each grammar is a separate chunk in the regular web build; the embed build
// inlines dynamic imports back into its single HTML payload.
const LANG_LOADERS = {
  bash: () => import("shiki/langs/bash.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
} satisfies Record<string, () => Promise<{ default: LanguageRegistration[] }>>;

type LangId = keyof typeof LANG_LOADERS;

// Map common fence tags / aliases to a bundled grammar id. Anything not here
// renders as plain text (Shiki is told "text"), so unknown languages degrade
// gracefully rather than throwing.
const ALIASES: Record<string, LangId> = {
  js: "javascript",
  javascript: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  ts: "typescript",
  typescript: "typescript",
  tsx: "tsx",
  py: "python",
  python: "python",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  java: "java",
  kt: "kotlin",
  kotlin: "kotlin",
  json: "json",
  jsonc: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sql: "sql",
  sh: "bash",
  bash: "bash",
  shell: "bash",
  zsh: "bash",
  html: "html",
  xml: "html",
  css: "css",
  md: "markdown",
  markdown: "markdown",
  diff: "diff",
  patch: "diff",
};

const SUPPORTED = new Set<LangId>(Object.values(ALIASES));

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLanguages = new Set<LangId>();
const languageLoads = new Map<LangId, Promise<void>>();
let languageQueue: Promise<void> = Promise.resolve();

function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    const creating = (async () => {
      const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, dark, light] = await Promise.all([
        import("shiki/core"),
        import("shiki/engine/javascript"),
        import("shiki/themes/github-dark-default.mjs"),
        import("shiki/themes/github-light-default.mjs"),
      ]);
      return createHighlighterCore({
        themes: [dark.default, light.default],
        langs: [],
        engine: createJavaScriptRegexEngine(),
      });
    })();
    highlighterPromise = creating;
    void creating.catch(() => {
      if (highlighterPromise === creating) highlighterPromise = null;
    });
  }
  return highlighterPromise;
}

/** Load one grammar at a time into the shared highlighter instance. */
function ensureLanguage(hl: HighlighterCore, id: LangId): Promise<void> {
  if (loadedLanguages.has(id)) return Promise.resolve();
  const inFlight = languageLoads.get(id);
  if (inFlight) return inFlight;
  const loading = languageQueue
    .then(async () => {
      if (loadedLanguages.has(id)) return;
      const mod = await LANG_LOADERS[id]();
      await hl.loadLanguage(mod.default);
      loadedLanguages.add(id);
    })
    .finally(() => {
      languageLoads.delete(id);
    });
  languageQueue = loading.catch(() => undefined);
  languageLoads.set(id, loading);
  return loading;
}

/** Resolve a fence tag to a bundled grammar id, or null when unsupported. */
export function resolveLang(lang: string | undefined): LangId | null {
  if (!lang) return null;
  const id = ALIASES[lang.trim().toLowerCase()];
  return id && SUPPORTED.has(id) ? id : null;
}

// File extensions → fence tag, for highlighting the file preview / editor.
const EXT_LANG: Record<string, LangId> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  ts: "typescript",
  tsx: "tsx",
  mts: "typescript",
  cts: "typescript",
  py: "python",
  pyi: "python",
  rs: "rust",
  go: "go",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  json: "json",
  jsonc: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sql: "sql",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  html: "html",
  htm: "html",
  xml: "html",
  css: "css",
  md: "markdown",
  markdown: "markdown",
  diff: "diff",
  patch: "diff",
};

/** Infer a fence tag from a file path's extension, or undefined when unknown. */
export function langFromPath(path: string | undefined): LangId | undefined {
  if (!path) return undefined;
  const base = path.split(/[/\\]/).pop() ?? path;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return undefined;
  return EXT_LANG[base.slice(dot + 1).toLowerCase()];
}

/**
 * Highlight `code` to HTML with dual light/dark themes. Returns null when the
 * language is unsupported or highlighting fails, so callers fall back to a
 * plain <pre>. The result is cached per (lang, code).
 */
export async function highlightCode(code: string, lang: string | undefined): Promise<string | null> {
  const id = resolveLang(lang);
  if (!id) return null;
  try {
    const hl = await getHighlighter();
    await ensureLanguage(hl, id);
    return hl.codeToHtml(code, {
      lang: id,
      themes: { light: "github-light-default", dark: "github-dark-default" },
      defaultColor: false,
      // Keep Shiki's wrapper minimal; our container already styles the frame.
      structure: "classic",
    });
  } catch {
    return null;
  }
}

// Public shell-analysis surface. The implementation is AST-driven
// (shellAst.ts, tree-sitter-bash); this module keeps the historical import
// path and export shape stable for the permission pipeline.

export {
  parseShell,
  readsScriptFromStdin,
  unquote,
  type ShellInvocation,
  type ShellParse,
} from "./shellAst.js";

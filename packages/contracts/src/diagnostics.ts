// Diagnostic vocabulary: provider-agnostic compiler/linter finding shape.
// Pure types — leaf module; the diagnostics tool and combinators live in
// tools/diagnostics.ts and re-export these for consumers.

export interface Diagnostic {
 /** 1-based line where the diagnostic starts. */
  line: number;
 /** 1-based column where the diagnostic starts. */
  column?: number;
 /** 1-based end line (inclusive). */
  endLine?: number;
 /** 1-based end column. */
  endColumn?: number;
  severity: "error" | "warning" | "info" | "hint";
 /** Human-readable message. */
  message: string;
 /** Source identifier (e.g. "typescript", "eslint", "rust-analyzer"). */
  source?: string;
 /** Diagnostic code, if the source provides one. */
  code?: string | number;
}

export interface DiagnosticsProvider {
 /** Return diagnostics for a single file. Empty array if clean; null when this
  * provider cannot answer (no IDE / language server), so a fallback may. */
  forFile(path: string): Promise<Diagnostic[] | null>;
 /** Return all diagnostics in the workspace (capped by the provider); null
  * when unavailable. */
  forWorkspace(): Promise<{ path: string; diagnostics: Diagnostic[] }[] | null>;
}

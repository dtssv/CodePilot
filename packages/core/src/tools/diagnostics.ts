// diagnostics: surface LSP / language-server diagnostics (errors, warnings,
// hints) to the agent. The host registers a DiagnosticsProvider returning
// per-file diagnostics on demand, so the agent can verify edits via the
// language server's verdict without running a full build.

import { z } from "zod";
import type { ToolDef } from "./types.js";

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

/** Ask each provider in order; the first non-null answer wins. */
export function chainDiagnostics(
  ...providers: (DiagnosticsProvider | undefined)[]
): DiagnosticsProvider | undefined {
  const list = providers.filter((p): p is DiagnosticsProvider => p !== undefined);
  if (list.length <= 1) return list[0];
  return {
    async forFile(path) {
      for (const p of list) {
        const r = await p.forFile(path).catch(() => null);
        if (r !== null) return r;
      }
      return null;
    },
    async forWorkspace() {
      for (const p of list) {
        const r = await p.forWorkspace().catch(() => null);
        if (r !== null) return r;
      }
      return null;
    },
  };
}

const UNAVAILABLE =
  "diagnostics are not available in this host — no IDE or language server " +
  "answered. Use `bash` to run the type-checker / linter directly " +
  "(e.g. `tsc --noEmit`, `eslint .`).";

/** Output caps so a provider returning a large set can't flood the turn. The
 * host may also cap its own results; these are a final safety bound here. */
const MAX_FILE_ENTRIES = 100;
const MAX_WORKSPACE_FILES = 50;
const MAX_WORKSPACE_ENTRIES = 200;

const diagnosticSchema = z.object({
  line: z.number(),
  column: z.number().optional(),
  endLine: z.number().optional(),
  endColumn: z.number().optional(),
  severity: z.enum(["error", "warning", "info", "hint"]),
  message: z.string(),
  source: z.string().optional(),
  code: z.union([z.string(), z.number()]).optional(),
});

const outputSchema = z.object({
  /** Present for a single-file query. */
  path: z.string().optional(),
  /** Present for a single-file query (severity-filtered, uncapped). */
  diagnostics: z.array(diagnosticSchema).optional(),
  /** Present for a workspace query: per-file groups after severity filtering. */
  files: z
    .array(z.object({ path: z.string(), diagnostics: z.array(diagnosticSchema) }))
    .optional(),
});

const schema = z.object({
  path: z
    .string()
    .optional()
    .describe(
      "File path to fetch diagnostics for. Omit to fetch workspace-wide " +
        "diagnostics (may be capped by the host)."
    ),
  severity: z
    .enum(["error", "warning", "info", "hint"])
    .optional()
    .describe(
      "Filter to a minimum severity. `error` (default) returns errors only; " +
        "`warning` returns warnings + errors; etc."
    ),
});

export const diagnosticsTool: ToolDef<typeof schema> & {
  provider?: DiagnosticsProvider;
} = {
  name: "diagnostics",
  description:
    "LSP diagnostics for a file (`path`) or the workspace. Prefer after edits; " +
    "cheaper than a full build. `severity` defaults to error. If no LSP is " +
    "connected, fall back to the project's checker via `bash`.",
  inputSchema: schema,
  outputSchema,
  permission: "read",
  async execute(input, ctx) {
    if (!diagnosticsTool.provider && !ctx.diagnosticsProvider) {
      return { content: UNAVAILABLE, isError: false };
    }
    const provider = ctx.diagnosticsProvider ?? diagnosticsTool.provider!;
    const minSeverity = input.severity ?? "error";
    const order = { error: 0, warning: 1, info: 2, hint: 3 } as const;

    const format = (path: string, d: Diagnostic): string => {
      const loc = `${path}:${d.line}${d.column ? ":" + d.column : ""}`;
      const src = d.source ? ` [${d.source}${d.code !== undefined ? ":" + d.code : ""}]` : "";
      return `${loc} ${d.severity}${src} ${d.message}`;
    };

    try {
      if (input.path) {
        const all = await provider.forFile(input.path);
        if (all === null) return { content: UNAVAILABLE, isError: false };
        const filtered = all.filter((d) => order[d.severity] <= order[minSeverity]);
        if (filtered.length === 0) {
          return { content: `no ${minSeverity}+ diagnostics in ${input.path}` };
        }
        const filePath = input.path;
        const rendered = filtered.map((d) => format(filePath, d)).sort();
        const shown = rendered.slice(0, MAX_FILE_ENTRIES);
        const omitted = rendered.length - shown.length;
        const footer =
          omitted > 0
            ? `\n…and ${omitted} more (capped at ${MAX_FILE_ENTRIES}; raise the severity filter to narrow).`
            : "";
        return {
          content: shown.join("\n") + footer,
          structuredContent: { path: filePath, diagnostics: filtered },
        };
      }
      const groups = await provider.forWorkspace();
      if (groups === null) return { content: UNAVAILABLE, isError: false };
      const lines: string[] = [];
      let total = 0;
      let files = 0;
      let cappedFiles = false;
      let cappedEntries = false;
      for (const g of groups) {
        const filtered = g.diagnostics.filter(
          (d) => order[d.severity] <= order[minSeverity]
        );
        if (filtered.length === 0) continue;
        if (files >= MAX_WORKSPACE_FILES) {
          cappedFiles = true;
          break;
        }
        files += 1;
        for (const d of filtered) {
          total += 1;
          if (lines.length >= MAX_WORKSPACE_ENTRIES) {
            cappedEntries = true;
            continue;
          }
          lines.push(format(g.path, d));
        }
      }
      if (lines.length === 0) {
        return { content: `no ${minSeverity}+ diagnostics in workspace` };
      }
      let footer = "";
      if (cappedFiles || cappedEntries) {
        footer =
          `\n…output capped (showing ${lines.length} of ${total}+ ${minSeverity}+ ` +
          `diagnostics across up to ${MAX_WORKSPACE_FILES} files). Fetch a specific ` +
          `file with \`path\`, or raise the severity filter.`;
      }
      const structuredFiles = groups
        .map((g) => ({
          path: g.path,
          diagnostics: g.diagnostics.filter(
            (d) => order[d.severity] <= order[minSeverity],
          ),
        }))
        .filter((g) => g.diagnostics.length > 0);
      return {
        content: `${total} ${minSeverity}+ diagnostic(s):\n${lines.join("\n")}${footer}`,
        structuredContent: { files: structuredFiles },
      };
    } catch (err) {
      return {
        content: `failed to fetch diagnostics: ${(err as Error).message}`,
        isError: true,
      };
    }
  },
};

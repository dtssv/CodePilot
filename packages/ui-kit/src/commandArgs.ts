export type ExportTranscriptFormat = "markdown" | "jsonl" | "invocations" | "html";

export function parseRewindArgs(args: string, opts?: { emptyCount?: number | undefined }): { count: number; files: boolean } {
  const parts = args.split(/\s+/).filter(Boolean);
  const numeric = parts.find((p) => /^\d+$/.test(p));
  const count = numeric === undefined ? (opts?.emptyCount ?? 1) : Math.max(1, Number(numeric));
  return { count, files: !parts.includes("--keep-files") };
}

export function parseExportArgs(args: string): {
  format: ExportTranscriptFormat;
  outPath?: string | undefined;
} {
  const parts = args.split(/\s+/).filter(Boolean);
  let format: ExportTranscriptFormat = "markdown";
  let outPath: string | undefined;
  for (const part of parts) {
    const low = part.toLowerCase();
    if (low === "md" || low === "markdown") format = "markdown";
    else if (low === "jsonl" || low === "json") format = "jsonl";
    else if (low === "invocations" || low === "invocation-ledger") format = "invocations";
    else if (low === "html" || low === "htm") format = "html";
    else if (!part.startsWith("-")) outPath = part;
  }
  return outPath === undefined ? { format } : { format, outPath };
}

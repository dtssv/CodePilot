// read_file: read file contents with cat -n style line numbers, binary
// detection, and a spill-to-artifact policy for very large files.

import { z } from "zod";
import { createReadStream } from "node:fs";
import { open, stat, readFile, readdir } from "node:fs/promises";
import { resolve, dirname, basename, join } from "node:path";
import type { ToolContext, ToolDef, ToolResult } from "@codepilot/kernel/types.js";
import { guardPath, sliceWithinCap, unsurfacedInstructionsNotice } from "./shared.js";
import { hashFileContent } from "@codepilot/workspace/fsObservation.js";
import { stripUtf8Bom } from "./utf8Bom.js";

const schema = z.object({
  path: z.string().describe("File path."),
  startLine: z.number().int().optional().describe("0-based start; negative counts from end."),
  maxLines: z.number().int().positive().max(50_000).optional().describe("Max lines (default 2000)."),
});

/** Spill full file text to an artifact when the *source* exceeds this. */
const SPILL_THRESHOLD = 60_000;

/** Hard byte ceiling on inline output (numbered window), kept as the
 * conservative fallback when token estimation undercounts dense content. */
export const INLINE_OUTPUT_BUDGET_BYTES = 40 * 1024;

/** Token target for one inline read window. Accumulate complete lines only
 * so every byte stays reachable via startLine. */
export const INLINE_OUTPUT_TOKEN_BUDGET = 10_000;

/** Above this size, prefer a streaming line walk instead of buffering the
 * whole file just to slice a window. */
const STREAM_THRESHOLD_BYTES = 1_048_576; // 1 MiB

/** Lines longer than this are truncated so one pathological minified file
 * cannot blow up the context. */
const MAX_LINE_CHARS = 2000;

/** Default hard ceiling on how many bytes a single read pulls into memory.
 * Deliberately wide (64 MiB) so ordinary source files are never affected; a
 * file above this is refused before its contents are buffered so a giant
 * log/data file can't OOM the process. Overridable via `config.maxReadBytes`. */
const DEFAULT_MAX_READ_BYTES = 64 * 1024 * 1024;

/** Stub returned when the same path+window is still fresh on disk. */
export const FILE_UNCHANGED_STUB = "File unchanged since last read; reuse the earlier tool_result.";

async function readPdfDocument(p: string, inputPath: string, st: Awaited<ReturnType<typeof stat>>, ctx: ToolContext): Promise<ToolResult | undefined> {
  // PDFs are document input, not text: models that consume them natively
  // get the attachment directly instead of a binary-file refusal. Intercept
  // before the text byte ceiling — the media cap (20 MiB) governs here.
  const head = await open(p, "r").then(async (h) => {
    try {
      const buf = Buffer.alloc(4);
      await h.read(buf, 0, 4, 0);
      return buf;
    } finally {
      await h.close();
    }
  });
  if (!(head.length >= 4 && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46)) {
    return undefined;
  }
  const PDF_CAP = 20 * 1024 * 1024;
  if (st.size > PDF_CAP) {
    return {
      content: `PDF too large: ${p} is ${st.size.toLocaleString()} bytes (> ${PDF_CAP.toLocaleString()} limit).`,
      isError: true,
    };
  }
  const buf = await readFile(p);
  return {
    content:
      `Loaded PDF ${inputPath} — ${st.size.toLocaleString()} bytes. ` +
      `The document is attached to this tool result as a document block.` +
      (await unsurfacedInstructionsNotice(p, ctx)),
    images: [
      {
        mediaType: "application/pdf",
        base64: buf.toString("base64"),
        fileName: inputPath.split("/").pop(),
      },
    ],
  };
}

type FileWindowData = {
  start: number;
  slice: string[];
  totalLines: number | null;
  textForHash: string | Buffer;
  fullTextForArtifact: string | undefined;
};

async function readFileWindowData(
  p: string,
  st: Awaited<ReturnType<typeof stat>>,
  initialStart: number,
  max: number,
): Promise<{ ok: true; data: FileWindowData } | { ok: false; result: ToolResult }> {
  let start = initialStart;
  const useStream = st.size > STREAM_THRESHOLD_BYTES;
  let slice: string[];
  let totalLines: number | null;
  let textForHash: string | Buffer;
  let fullTextForArtifact: string | undefined;

  if (useStream) {
    if (await sniffBinary(p)) {
      return {
        ok: false,
        result: {
          content:
            `binary file: ${p} (${st.size} bytes). Not displayed. ` +
            `For images use \`read_image\` when available; otherwise inspect with a shell or other available tools.`,
          isError: true,
        },
      };
    }
    const enc = await sniffEncoding(p);
    if (enc === "utf16") {
      return {
        ok: false,
        result: {
          content: `UTF-16 encoded file: ${p}. Convert to UTF-8 before reading with read_file.`,
          isError: true,
        },
      };
    }
    let countedTotal: number | null = null;
    if (start < 0) {
      countedTotal = await countFileLines(p);
      start = Math.max(0, countedTotal + start);
    }
    const streamed = await readLineWindow(p, start, max);
    slice = streamed.lines;
    // Strip a leading BOM from the first returned line when start===0.
    if (start === 0 && slice.length > 0 && slice[0]!.charCodeAt(0) === 0xfeff) {
      slice[0] = slice[0]!.slice(1);
    }
    totalLines = countedTotal ?? streamed.totalLines;
    textForHash = Buffer.from(slice.join("\n"), "utf-8");
  } else {
    const buf = await readFile(p);
    if (isBinary(buf)) {
      return {
        ok: false,
        result: {
          content:
            `binary file: ${p} (${buf.length} bytes). Not displayed. ` +
            `For images use \`read_image\` when available; otherwise inspect with a shell or other available tools.`,
          isError: true,
        },
      };
    }
    if (isUtf16Bom(buf)) {
      return {
        ok: false,
        result: {
          content: `UTF-16 encoded file: ${p}. Convert to UTF-8 before reading with read_file.`,
          isError: true,
        },
      };
    }
    const text = stripUtf8Bom(buf.toString("utf-8")).text;
    const lines = text.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    if (start < 0) start = Math.max(0, lines.length + start);
    slice = lines.slice(start, start + max);
    totalLines = lines.length;
    textForHash = buf;
    if (text.length > (readFileTool.spillThreshold ?? SPILL_THRESHOLD)) fullTextForArtifact = text;
  }

  return {
    ok: true,
    data: { start, slice, totalLines, textForHash, fullTextForArtifact },
  };
}

export const readFileTool: ToolDef<typeof schema> = {
  name: "read_file",
  exposure: "direct",
  description:
    "Read a text file with `N: line` numbering. Prefer over shell cat/head/tail: supports windows and unchanged-file detection for safe edits. " +
    "Use grep/glob when the path is unknown. Window with startLine/maxLines (negative startLine = tail); " +
    "same path+window while unchanged returns a short stub; parallelize independent reads; oversized output spills to read_artifact.",
  inputSchema: schema,
  permission: "read",
  permissionDomain: { kind: "path", inputField: "path" },
  spillThreshold: SPILL_THRESHOLD,
  async execute(input, ctx) {
    const guard = await guardPath(ctx, input.path, "read");
    if (guard) return guard;
    const p = resolve(ctx.cwd, input.path);
    const denied = devicePathDenied(p);
    if (denied) {
      return { content: denied, isError: true };
    }
    let st: Awaited<ReturnType<typeof stat>>;
    try {
      st = await stat(p);
    } catch (err) {
      const hint = await suggestSiblingPaths(p);
      return {
        content: `ENOENT: ${p} (${(err as Error).message})${hint ? `\n${hint}` : ""}`,
        isError: true,
      };
    }
    if (st.isDirectory()) {
      return {
        content: `EISDIR: ${p} is a directory. Use \`glob\` to find files.`,
        isError: true,
      };
    }
    const max = input.maxLines ?? 2000;
    // Negative startLine resolves against total line count below (tail window).
    let start = input.startLine ?? 0;
    const readWindow = { startLine: start, maxLines: max };
    // Same path+window still fresh → skip the disk read and keep tokens down.
    // A path whose earlier content was dropped by compaction must re-read so
    // the model can see it again (and clear the dropped mark via observeFile).
    const compactedDropped = ctx.isCompactedDroppedPath?.(p) === true;
    if (
      !compactedDropped &&
      ctx.isUnchangedRead?.(p, readWindow, {
        mtimeMs: st.mtimeMs,
        size: st.size,
      })
    ) {
      return {
        content: `${FILE_UNCHANGED_STUB} (${p})${await unsurfacedInstructionsNotice(p, ctx)}`,
      };
    }
    const pdf = await readPdfDocument(p, input.path, st, ctx);
    if (pdf) return pdf;
    const maxReadBytes = ctx.config?.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
    // Enforce the byte ceiling for both stream and buffered paths.
    if (st.size > maxReadBytes) {
      const mib = (n: number) => (n / (1024 * 1024)).toFixed(1);
      return {
        content:
          `file too large: ${p} is ${st.size.toLocaleString()} bytes ` +
          `(${mib(st.size)} MiB), over the read limit of ${maxReadBytes.toLocaleString()} bytes ` +
          `(${mib(maxReadBytes)} MiB). Use a tighter \`startLine\`/\`maxLines\` window or raise \`maxReadBytes\`.`,
        isError: true,
      };
    }
    const window = await readFileWindowData(p, st, start, max);
    if (!window.ok) return window.result;
    start = window.data.start;
    const { slice, totalLines, textForHash, fullTextForArtifact } = window.data;

    if (totalLines !== null && start >= totalLines && start > 0) {
      return {
        content:
          `startLine ${start} is past end of file (${totalLines} line${totalLines === 1 ? "" : "s"}). ` + `Use startLine 0..${Math.max(0, totalLines - 1)}.`,
        isError: true,
      };
    }
    if (start > 0 && slice.length === 0) {
      return {
        content: `startLine ${start} produced an empty window${totalLines !== null ? ` (${totalLines} lines total)` : ""}. Lower startLine.`,
        isError: true,
      };
    }

    const numberedLines = slice.map((l, i) => formatLine(start + i + 1, l));
    const numbered = numberedLines.join("\n");
    if (totalLines === 1 && slice.length === 1 && slice[0] === "" && start === 0) {
      ctx.observeFile?.(
        p,
        { mtimeMs: st.mtimeMs, size: st.size },
        hashFileContent(typeof textForHash === "string" ? Buffer.from(textForHash) : textForHash),
        readWindow,
      );
      return {
        content: `(empty file: ${p})${await unsurfacedInstructionsNotice(p, ctx)}`,
      };
    }

    let header = totalLines !== null ? `(${totalLines} lines, ${st.size} bytes` : `(≥${start + slice.length} lines shown, ${st.size} bytes`;
    if (start > 0 || (totalLines !== null && start + max < totalLines) || totalLines === null) {
      header += `; showing lines ${start + 1}-${start + slice.length}`;
    }
    if (totalLines !== null && start + slice.length < totalLines) {
      header += `; next startLine=${start + slice.length}`;
    }
    header += ")";

    let artifactRef: string | undefined;
    if (fullTextForArtifact) {
      artifactRef = await ctx.artifact(fullTextForArtifact, `read_file:${input.path}`);
      header =
        `(${totalLines} lines, ${st.size} bytes; full content saved to artifact ${artifactRef}` +
        `; showing lines ${start + 1}-${start + slice.length}` +
        (start + slice.length < totalLines! ? `; next startLine=${start + slice.length}` : "") +
        `)`;
    }

    const { body, truncated: truncatedInline, tokens: inlineTokens, bytes: inlineBytes } = truncateNumberedByBudget(numberedLines);
    if (truncatedInline && !artifactRef) {
      artifactRef = await ctx.artifact(numbered, `read_file_window:${input.path}`);
    }

    let content = `${header}\n\n${body}`;
    if (truncatedInline) {
      content +=
        `\n\n[... inline output capped at ${INLINE_OUTPUT_TOKEN_BUDGET.toLocaleString()} tokens ` +
        `(${inlineTokens.toLocaleString()} emitted, ${inlineBytes.toLocaleString()} bytes` +
        (artifactRef ? `); full window in artifact ${artifactRef} — use read_artifact or raise startLine` : `); raise startLine / lower maxLines`) +
        ` ...]`;
    }
    content += await unsurfacedInstructionsNotice(p, ctx);

    ctx.observeFile?.(
      p,
      { mtimeMs: st.mtimeMs, size: st.size },
      hashFileContent(typeof textForHash === "string" ? Buffer.from(textForHash) : textForHash),
      readWindow,
    );
    return { content, artifactRef };
  },
};

function formatLine(n: number, text: string): string {
  const body =
    text.length > MAX_LINE_CHARS
      ? (() => {
          const kept = sliceWithinCap(text, MAX_LINE_CHARS);
          return `${kept}… [${text.length - kept.length} chars truncated]`;
        })()
      : text;
  // No padStart: padded line numbers inflate prompt-cache miss / token cost
  // without a readability win for the model.
  return `${n}\t${body}`;
}

/** Conservative inline token estimate: CJK codepoints bill one token each;
 * remaining non-whitespace bills ~1 token per 3 code units (matching dense
 * code/punctuation without importing the context tokenizer into tools). */
function estimateInlineTokens(text: string): number {
  let cjk = 0;
  let nonWhitespace = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c <= 32) continue;
    nonWhitespace++;
    if ((c >= 0x3000 && c <= 0x30ff) || (c >= 0x3400 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xff00 && c <= 0xffef)) {
      cjk++;
    }
  }
  if (nonWhitespace === 0) return 0;
  return Math.max(1, Math.ceil(cjk + (nonWhitespace - cjk) / 3));
}

/** Keep whole numbered lines under a token target and a UTF-8 byte ceiling,
 * returning the consumed counts so continuation markers stay precise. */
export function truncateNumberedByBudget(
  numberedLines: string[],
  budgetTokens = INLINE_OUTPUT_TOKEN_BUDGET,
  budgetBytes = INLINE_OUTPUT_BUDGET_BYTES,
): { body: string; truncated: boolean; tokens: number; bytes: number } {
  const kept: string[] = [];
  let usedBytes = 0;
  let usedTokens = 0;
  let previous = "";
  for (const line of numberedLines) {
    const addedBytes = Buffer.byteLength(line, "utf-8") + (kept.length > 0 ? 1 : 0);
    // The separator newline's token impact is negligible; estimate each line
    // directly to keep accumulation additive and cheap.
    const lineTokens = estimateInlineTokens(line);
    const addedTokens = lineTokens + (kept.length > 0 && previous !== "" && line !== "" ? 1 : 0);
    if (usedBytes + addedBytes > budgetBytes || usedTokens + addedTokens > budgetTokens) {
      return { body: kept.join("\n"), truncated: true, tokens: usedTokens, bytes: usedBytes };
    }
    kept.push(line);
    usedBytes += addedBytes;
    usedTokens += addedTokens;
    previous = line;
  }
  return { body: kept.join("\n"), truncated: false, tokens: usedTokens, bytes: usedBytes };
}

/** Keep whole numbered lines under a UTF-8 byte budget (legacy helper). */
export function truncateNumberedByBytes(numberedLines: string[], budgetBytes: number): { body: string; truncated: boolean } {
  const kept: string[] = [];
  let used = 0;
  for (const line of numberedLines) {
    const add = Buffer.byteLength(line, "utf-8") + (kept.length > 0 ? 1 : 0);
    if (used + add > budgetBytes) {
      return { body: kept.join("\n"), truncated: true };
    }
    kept.push(line);
    used += add;
  }
  return { body: kept.join("\n"), truncated: false };
}

/** Refuse device/proc paths that hang or never EOF. */
function devicePathDenied(absPath: string): string | null {
  const n = absPath.replace(/\\/g, "/");
  if (n === "/dev/zero" || n === "/dev/random" || n === "/dev/urandom" || n === "/dev/full" || /^\/dev\/fd\//.test(n) || /^\/proc\/\d+\/fd\//.test(n)) {
    return `refusing to read device/special path: ${absPath}`;
  }
  return null;
}

function isUtf16Bom(buf: Buffer): boolean {
  return (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) || (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff);
}

async function sniffEncoding(path: string): Promise<"utf8" | "utf16" | "unknown"> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(4);
    const { bytesRead } = await fh.read(buf, 0, 4, 0);
    if (bytesRead >= 2 && isUtf16Bom(buf.subarray(0, bytesRead))) return "utf16";
    return "utf8";
  } finally {
    await fh.close();
  }
}

/** Cheap binary sniff: NUL byte in the first 8KB. */
function isBinary(buf: Buffer): boolean {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** Read the first 8KB and apply the same NUL sniff as the buffered path. */
async function sniffBinary(path: string): Promise<boolean> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, 8192, 0);
    return isBinary(buf.subarray(0, bytesRead));
  } finally {
    await fh.close();
  }
}

/** Count lines in a file via streaming (for negative startLine / tail windows). */
async function countFileLines(path: string): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    let count = 0;
    let sawContent = false;
    let partial = false;
    const stream = createReadStream(path, {
      encoding: "utf-8",
      highWaterMark: 64 * 1024,
    });
    stream.on("data", (chunk: string | Buffer) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
      if (text.length > 0) sawContent = true;
      for (let i = 0; i < text.length; i++) {
        if (text[i] === "\n") {
          count++;
          partial = false;
        } else {
          partial = true;
        }
      }
    });
    stream.on("end", () => {
      if (partial || (sawContent && count === 0)) count++;
      // Match buffered split: trailing newline does not create an extra empty line.
      // count of `\n` equals line count when file ends with newline; if partial tail,
      // we already +1. Empty file → 1 empty line (matches buffered pop logic → 1).
      if (!sawContent) count = 1;
      resolvePromise(count);
    });
    stream.on("error", reject);
  });
}

/**
 * Stream a line window without buffering the whole file. The per-line buffer is
 * capped at `MAX_LINE_CHARS + 1`, so a pathological single-line dump cannot
 * grow past that cap in memory. Stops once the requested window is filled
 * (does not scan the rest for a total line count).
 */
async function readLineWindow(path: string, start: number, max: number): Promise<{ lines: string[]; totalLines: number | null }> {
  return new Promise((resolvePromise, reject) => {
    const lines: string[] = [];
    let index = 0;
    let settled = false;
    // One char past the truncation point is enough to prove overflow.
    const lineBufferCap = MAX_LINE_CHARS + 1;
    let lineBuffer = "";
    const stream = createReadStream(path, {
      encoding: "utf-8",
      highWaterMark: 64 * 1024,
    });

    const done = (totalLines: number | null): void => {
      if (settled) return;
      settled = true;
      stream.destroy();
      resolvePromise({ lines, totalLines });
    };

    const appendToLineBuffer = (segment: string): void => {
      if (lineBuffer.length >= lineBufferCap) return;
      lineBuffer += segment;
      if (lineBuffer.length > lineBufferCap) lineBuffer = sliceWithinCap(lineBuffer, lineBufferCap);
    };

    const flushLine = (): void => {
      // Strip a trailing CR from CRLF so numbering matches buffered split(/\r?\n/).
      const raw = lineBuffer.endsWith("\r") ? lineBuffer.slice(0, -1) : lineBuffer;
      lineBuffer = "";
      if (index >= start && lines.length < max) {
        lines.push(raw);
      }
      index++;
      if (lines.length >= max && index > start + max) {
        done(null);
      }
    };

    stream.on("data", (chunk: string | Buffer) => {
      if (settled) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf-8");
      let startPos = 0;
      let newlinePos: number;
      while ((newlinePos = text.indexOf("\n", startPos)) !== -1) {
        appendToLineBuffer(text.slice(startPos, newlinePos));
        flushLine();
        if (settled) return;
        startPos = newlinePos + 1;
      }
      appendToLineBuffer(text.slice(startPos));
    });
    stream.on("end", () => {
      if (settled) return;
      if (lineBuffer.length > 0 || index === 0) flushLine();
      if (!settled) done(index);
    });
    stream.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/** ENOENT hint: suggest similarly named siblings in the parent dir. */
async function suggestSiblingPaths(absPath: string): Promise<string | null> {
  const parent = dirname(absPath);
  const want = basename(absPath).toLowerCase();
  if (!want) return null;
  let names: string[];
  try {
    names = await readdir(parent);
  } catch {
    return null;
  }
  const scored = names
    .map((n) => ({ n, d: editDistance(want, n.toLowerCase()) }))
    .filter((x) => x.d <= Math.max(2, Math.floor(want.length / 3)))
    .sort((a, b) => a.d - b.d)
    .slice(0, 5);
  if (scored.length === 0) return null;
  return `Did you mean: ${scored.map((x) => join(parent, x.n)).join(", ")}?`;
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 8) return 99;
  const dp = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
    }
  }
  return dp[m]![n]!;
}

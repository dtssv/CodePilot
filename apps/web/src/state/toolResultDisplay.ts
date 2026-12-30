/**
 * Display-layer mapping for tool_result bodies.
 *
 * Harness / tool stubs stay English for the model; the UI maps known patterns
 * to short, localized copy. Dynamic OS/tool detail (paths, errno text) is kept.
 * Unknown output passes through unchanged.
 */

export type InterruptedKind = "outcome_unknown" | "not_started" | "steer_skipped";

export type ToolResultDisplayKind = "interrupted" | "harness_error" | "raw";

export interface ToolResultDisplay {
  text: string;
  kind: ToolResultDisplayKind;
  /** Label key for `t()`: interrupted | error | result */
  labelKey: "interrupted" | "error" | "result";
}

/** Parse `exit_code: N` from a shell tool result so the error badge can
 * show a compact `exit code 1` line. */
export function toolExitCode(result: string | undefined): number | undefined {
  if (!result) return undefined;
  const m = /(?:^|\n)exit_code:\s*(-?\d+)/.exec(result);
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

/** Match prefixes of the stubs in packages/core agent-messages / agent-barrier. */
export function classifyInterruptedResult(content: string | undefined): InterruptedKind | null {
  if (!content || !content.startsWith("[interrupted:")) return null;
  if (content.includes("outcome is UNKNOWN") || content.includes("result was recorded")) {
    return "outcome_unknown";
  }
  if (content.includes("user message was injected")) return "steer_skipped";
  if (content.includes("before this tool started")) return "not_started";
  return "outcome_unknown";
}

/** English keys for `t()` — keep in sync with ZH entries in i18n.ts. */
export function interruptedResultKey(kind: InterruptedKind): string {
  switch (kind) {
    case "outcome_unknown":
      return "Interrupted: outcome unknown — verify state before retrying.";
    case "not_started":
      return "Interrupted: this tool never started — safe to retry.";
    case "steer_skipped":
      return "Interrupted: a new message arrived before this tool started — safe to retry.";
  }
}

const TRUNCATED_CALL_PREFIX = "This tool call was cut off by the output-token limit before its arguments were complete";
const MALFORMED_CALL_PREFIX = "This tool call's arguments were not valid JSON, so it was NOT executed";

/** Known edit_file / applyEdit detail phrases → i18n keys. */
const EDIT_DETAIL_KEYS: Array<{ match: RegExp; key: string }> = [
  {
    match: /^search and replace are identical — no changes to apply$/,
    key: "search and replace are identical — no changes to apply",
  },
  { match: /^search must not be empty$/, key: "search must not be empty" },
  { match: /^no match$/, key: "no match" },
  { match: /^no edits$/, key: "no edits" },
  { match: /^invalid regex: (.+)$/, key: "invalid regex: $DETAIL" },
  {
    match: /^ambiguous: (\d+) occurrences \(pass global_replace=true to replace all\)$/,
    key: "ambiguous: $N occurrences (pass global_replace=true to replace all)",
  },
  {
    match: /^ambiguous: (\d+) identical lines$/,
    key: "ambiguous: $N identical lines",
  },
  {
    match: /^ambiguous after typography normalization \((\d+) blocks\)$/,
    key: "ambiguous after typography normalization ($N blocks)",
  },
];

function localizeEditDetail(detail: string, t: (key: string) => string): string {
  for (const { match, key } of EDIT_DETAIL_KEYS) {
    const m = match.exec(detail);
    if (!m) continue;
    let out = t(key);
    if (out.includes("$DETAIL") && m[1]) out = out.replace("$DETAIL", m[1]);
    if (out.includes("$N") && m[1]) out = out.replace(/\$N/g, m[1]);
    return out;
  }
  return detail;
}

/** Localize apply_patch / applyHunk detail phrases inside a failure body. */
function localizeApplyPatchDetail(detail: string, t: (key: string) => string): string {
  // "<path> hunk #N: <inner>"
  const withHunk = /^(.+?) hunk #(\d+): ([\s\S]+)$/.exec(detail);
  if (withHunk) {
    return t("$PATH hunk #$N: $DETAIL").replace("$PATH", withHunk[1]!).replace("$N", withHunk[2]!).replace("$DETAIL", localizeHunkFailure(withHunk[3]!, t));
  }
  return localizeHunkFailure(detail, t);
}

function localizeHunkFailure(inner: string, t: (key: string) => string): string {
  const ctxMissing = /^hunk did not apply: @@ context not found: ([\s\S]+)$/.exec(inner);
  if (ctxMissing) {
    return t("hunk did not apply: @@ context not found: $1").replace("$1", ctxMissing[1]!);
  }

  const notFound = /^hunk did not apply: context\/removed lines not found\. Expected: ([\s\S]*?)(?:\nClosest in file:\n([\s\S]*))?$/.exec(inner);
  if (notFound) {
    let out = t("hunk did not apply: context/removed lines not found. Expected: $1").replace("$1", notFound[1]!.trimEnd());
    if (notFound[2] !== undefined && notFound[2].length > 0) {
      out += `\n${t("Closest in file:")}\n${notFound[2]}`;
    }
    return out;
  }

  const ambiguous =
    /^hunk did not apply: ambiguous match \((\d+) occurrences\)\. Add more context lines or an @@ anchor so the hunk matches exactly once\.$/.exec(inner);
  if (ambiguous) {
    return t("hunk did not apply: ambiguous match ($N occurrences). Add more context lines or an @@ anchor so the hunk matches exactly once.").replace(
      "$N",
      ambiguous[1]!,
    );
  }

  if (inner.startsWith("hunk did not apply:")) {
    return t("hunk did not apply: $1").replace("$1", inner.slice("hunk did not apply:".length).trim());
  }
  return inner;
}

/**
 * Friendly copy for write guards. The model still sees the English tool text;
 * this only rewrites what the transcript shows.
 */
export function localizeWriteGuard(raw: string, t: (key: string) => string): string | null {
  const wrapped = /^edit_file failed: ([\s\S]+)$/.exec(raw) ?? /^apply_patch failed \(no files written\): ([\s\S]+)$/.exec(raw);
  const body = wrapped?.[1] ?? raw;

  const compacted = /^fs_guard: refusing to modify (.+?) — its earlier content was dropped during context compaction\./.exec(body);
  if (compacted) {
    return t("Could not change $PATH: its earlier content was dropped during context compaction. Re-read it first.").replace(
      "$PATH",
      compacted[1]!,
    );
  }

  const unread = /^fs_guard: refusing to modify (.+?) — you have not read it in this session\./.exec(body);
  if (unread) {
    return t("Could not change $PATH: this session has not read the file yet.").replace("$PATH", unread[1]!);
  }

  const stale = /^fs_guard: (.+?) changed on disk since you last read it /.exec(body);
  if (stale) {
    return t("Could not change $PATH: the file changed on disk after it was last read.").replace("$PATH", stale[1]!);
  }

  const raced = /^(.+?) was modified on disk while the edit was being prepared \(FILE_UNEXPECTEDLY_MODIFIED; was \d+ bytes, now \d+\)\./.exec(body);
  if (raced) {
    return t("Could not change $PATH: the file changed on disk while the edit was being prepared.").replace("$PATH", raced[1]!);
  }

  const unverifiable = /^failed to re-(?:read|stat) (.+?) before write: ([\s\S]+)\. Refusing to commit \(FILE_BASELINE_UNVERIFIABLE\)\.\s*$/.exec(body);
  if (unverifiable) {
    return t("Could not change $PATH: the file could not be re-read before writing ($DETAIL).")
      .replace("$PATH", unverifiable[1]!)
      .replace("$DETAIL", unverifiable[2]!);
  }
  if (/^Refusing to commit \(FILE_BASELINE_UNVERIFIABLE\)\.\s*$/.test(body)) {
    return t("Could not save the file: its contents could not be verified before writing.");
  }

  const appeared = /^"Add File (.+?)" appeared on disk after planning \(FILE_UNEXPECTEDLY_MODIFIED\)\./.exec(body);
  if (appeared) {
    return t("Could not add $PATH: that file appeared on disk after the patch was planned.").replace("$PATH", appeared[1]!);
  }
  const moved = /^Move destination (.+?) appeared on disk after planning \(FILE_UNEXPECTEDLY_MODIFIED\)\./.exec(body);
  if (moved) {
    return t("Could not move to $PATH: that path appeared on disk after the patch was planned.").replace("$PATH", moved[1]!);
  }

  return null;
}

/** Localize apply_patch failure bodies; returns null when not a match. */
export function localizeApplyPatchResult(raw: string, t: (key: string) => string): string | null {
  const failed = /^(?:apply|apply_patch) failed \(no files written\): ([\s\S]+)$/.exec(raw);
  if (failed) {
    const guard = localizeWriteGuard(failed[1]!, t);
    if (guard !== null) return guard;
    return t("apply failed (no files written): $1").replace("$1", localizeApplyPatchDetail(failed[1]!, t));
  }
  return null;
}

/** Localize edit_file failure bodies; returns null when not an edit_file stub. */
export function localizeEditFileResult(raw: string, t: (key: string) => string): string | null {
  const failed =
    /^edit_file failed \(([^)]+)\): (.+)\. No changes were written\.(?: This file's earlier content was dropped during context compaction — call read_file on .+ before retrying\.)?\s*$/.exec(
      raw,
    );
  if (failed) {
    const strategy = failed[1]!;
    let body = failed[2]!;
    const numbered = /^edit #(\d+) ([^:]+): (.+)$/.exec(body);
    if (numbered) {
      const detail = localizeEditDetail(numbered[3]!, t);
      body = t("edit #$N $STRATEGY: $DETAIL").replace("$N", numbered[1]!).replace("$STRATEGY", numbered[2]!).replace("$DETAIL", detail);
    } else {
      body = localizeEditDetail(body, t);
    }
    return t("edit_file failed ($STRATEGY): $DETAIL. No changes were written.").replace("$STRATEGY", strategy).replace("$DETAIL", body);
  }

  const already = /^edit_file: no changes to apply on (.+) \(content already matched\)\.\s*$/.exec(raw);
  if (already) {
    return t("edit_file: no changes to apply on $PATH (content already matched).").replace("$PATH", already[1]!);
  }

  const concurrent = /^edit_file failed: (.+) was modified on disk while applying the edit \(FILE_UNEXPECTEDLY_MODIFIED\)\. Re-read and retry\.\s*$/.exec(raw);
  if (concurrent) {
    return t("edit_file failed: $PATH was modified on disk while applying the edit. Re-read and retry.").replace("$PATH", concurrent[1]!);
  }

  return null;
}

type Rule = {
  /** Full-string match; capture groups fill $1/$2/… in `key`. */
  match: RegExp;
  key: string;
  kind?: ToolResultDisplayKind;
  labelKey?: ToolResultDisplay["labelKey"];
};

/**
 * High-frequency tool / harness result templates. Order matters (first hit wins).
 * Prefer anchoring on stable English prefixes; keep paths / errno in captures.
 */
const RESULT_RULES: Rule[] = [
  // --- common short stubs (ok or error) ---
  {
    match: /^\(no matches\)$/,
    key: "(no matches)",
    kind: "raw",
    labelKey: "result",
  },
  {
    match: /^\(no output\)$/,
    key: "(no output)",
    kind: "raw",
    labelKey: "result",
  },
  {
    match: /^File unchanged since last read; reuse the earlier tool_result\. \((.+)\)$/,
    key: "File unchanged since last read ($1).",
    kind: "raw",
    labelKey: "result",
  },
  {
    match: /^\(empty file: (.+)\)$/,
    key: "(empty file: $1)",
    kind: "raw",
    labelKey: "result",
  },
  {
    match: /^write_file: no changes to apply on (.+) \(content already matched\)\.\s*$/,
    key: "write_file: no changes to apply on $PATH (content already matched).",
    kind: "raw",
    labelKey: "result",
  },
  {
    match: /^no results for "(.+)"\.$/,
    key: 'no results for "$1".',
    kind: "raw",
    labelKey: "result",
  },

  // --- mode / permission / unknown ---
  {
    match: /^tool (\S+) is not allowed in (.+) mode$/,
    key: "tool $1 is not allowed in $2 mode",
  },
  {
    match: /^permission denied for tool (\S+)$/,
    key: "Permission denied for tool $TOOL",
  },
  { match: /^unknown tool: (.+)$/, key: "Unknown tool: $TOOL" },
  {
    match: /^blocked by PreToolUse hook: (.*)$/s,
    key: "Blocked by PreToolUse hook: $REASON",
  },

  // --- read / write / path ---
  { match: /^path not found: (.+)$/, key: "path not found: $1" },
  { match: /^failed to read (.+): (.+)$/, key: "failed to read $1: $2" },
  { match: /^cannot read (.+): (.+)$/, key: "cannot read $1: $2" },
  { match: /^sandbox: path not allowed$/, key: "sandbox: path not allowed" },
  {
    match: /^sandbox: reading (.+) is blocked \(sensitive path\)\. Ask the user to provide the needed information directly\.$/,
    key: "Could not read $1: this path is blocked as sensitive.",
  },
  {
    match: /^sandbox: mode is read-only; writing (.+) is not allowed\.$/,
    key: "Could not write $1: the sandbox is read-only.",
  },
  {
    match: /^sandbox: writing (.+?) is outside the writable roots \((.+)\)\. Add it to sandbox\.writablePaths or sandbox\.mode="off" to allow\.$/,
    key: "Could not write $1: it is outside the writable folders ($2).",
  },
  {
    match: /^EISDIR: (.+) is a directory\. Use `glob` to find files\.$/,
    key: "EISDIR: $1 is a directory. Use glob to find files.",
  },
  // ENOENT may append a sibling-hint newline — localize the first line only via prefix rules below.
  {
    match: /^binary file: (.+) \((\d+) bytes\)\. Not displayed\. For images use `read_image` when available; otherwise inspect with a shell or other available tools\.$/,
    key: "binary file: $1 ($2 bytes). Not displayed. Use read_image for images when available, or inspect with a shell or other available tools.",
  },
  {
    match: /^UTF-16 encoded file: (.+)\. Convert to UTF-8 before reading with read_file\.$/,
    key: "UTF-16 encoded file: $1. Convert to UTF-8 before reading with read_file.",
  },
  {
    match: /^startLine (\d+) is past end of file \(([^)]+)\)/,
    key: "startLine $1 is past end of file ($2).",
  },
  {
    match: /^startLine (\d+) produced an empty window/,
    key: "startLine $1 produced an empty window",
  },
  { match: /^read_artifact failed: (.+)$/, key: "read_artifact failed: $1" },

  // --- apply_patch (simple one-liners; multiline "apply failed" handled below) ---
  { match: /^parse error: (.+)$/s, key: "parse error: $1" },
  {
    match: /^patch contained no file operations$/,
    key: "patch contained no file operations",
  },
  {
    match: /^apply_patch: "Add File (.+?)" targets a file that already exists\.[\s\S]*$/,
    key: 'apply_patch: "Add File $1" targets a file that already exists.',
  },
  {
    match: /^apply_patch: Move to (.+?) already exists\.[\s\S]*$/,
    key: "apply_patch: Move to $1 already exists.",
  },
  {
    match: /^patch aborted: ([\s\S]+)$/,
    key: "patch aborted: $1",
  },
  { match: /^partial failure: ([\s\S]+)$/, key: "partial failure: $1" },

  // --- web ---
  { match: /^web_fetch refused: (.+)$/, key: "web_fetch refused: $1" },
  {
    match: /^web_fetch failed for (.+): (.+)$/,
    key: "web_fetch failed for $1: $2",
  },
  {
    match: /^web_search \((.+)\) failed: (.+)$/,
    key: "web_search ($1) failed: $2",
  },

  // --- MCP / tools registry ---
  {
    match: /^No MCP servers are available\.$/,
    key: "No MCP servers are available.",
  },
  {
    match: /^No MCP prompts are available\.$/,
    key: "No MCP prompts are available.",
  },
  {
    match: /^No MCP resources are available\.$/,
    key: "No MCP resources are available.",
  },
  {
    match: /^No MCP tools are available\.(.*)$/s,
    key: "No MCP tools are available.$1",
  },
  {
    match: /^Unknown MCP tool: (.+)\. Run action:"list" to see valid names\.$/,
    key: 'Unknown MCP tool: $1. Run action:"list" to see valid names.',
  },
  {
    match: /^Unknown tool: (.+)\. Run action:"list" to see valid names\.$/,
    key: 'Unknown tool: $1. Run action:"list" to see valid names.',
  },
  {
    match: /^`batch` requires a non-empty `calls` array\.$/,
    key: "`batch` requires a non-empty `calls` array.",
  },
  { match: /^get_prompt failed: (.+)$/, key: "get_prompt failed: $1" },
  { match: /^read_resource failed: (.+)$/, key: "read_resource failed: $1" },

  // --- jobs / subagents ---
  {
    match: /^job (\S+) is not running \(status: ([^)]+)\)[\s\S]*$/,
    key: "job $1 is not running (status: $2)",
  },
  {
    match: /^job (.+) is already (.+) — nothing to kill$/,
    key: "job $1 is already $2 — nothing to kill",
  },
  {
    match: /^sub-agent (.+) is already (.+) — nothing to interrupt\.$/,
    key: "sub-agent $1 is already $2 — nothing to interrupt.",
  },
  {
    match: /^No background sub-agent with session_id (.+)\.$/,
    key: "No background sub-agent with session_id $1.",
  },

  // --- notebook / image / misc tools ---
  {
    match: /^Failed to read notebook: (.+)$/,
    key: "Failed to read notebook: $1",
  },
  {
    match: /^cell_index (\d+) out of range \(notebook has (.+) cells\)$/,
    key: "cell_index $1 out of range (notebook has $2 cells)",
  },
  {
    match: /^Cell edited in memory but failed to write notebook: (.+)$/,
    key: "Cell edited in memory but failed to write notebook: $1",
  },
  {
    match: /^Current model \((.+)\) does not advertise image\/vision input$/,
    key: "Current model ($1) does not advertise image/vision input",
  },
  {
    match: /^unsupported image format "(.+)"\. Accepted:(.*)$/s,
    key: 'unsupported image format "$1". Accepted:$2',
  },
  {
    match: /^image generation is not configured\. Set (.+)$/,
    key: "image generation is not configured. Set $1",
  },
  {
    match: /^image generation failed: (.+)$/,
    key: "image generation failed: $1",
  },
  {
    match: /^failed to save generated image: (.+)$/,
    key: "failed to save generated image: $1",
  },
  { match: /^prompt is required$/, key: "prompt is required" },
  {
    match: /^LSP navigation is not available in this session\.$/,
    key: "LSP navigation is not available in this session.",
  },
  {
    match: /^lsp_navigate \((.+)\) unavailable: (.+)\.$/,
    key: "lsp_navigate ($1) unavailable: $2.",
  },
  {
    match: /^failed to fetch diagnostics: (.+)$/,
    key: "failed to fetch diagnostics: $1",
  },
  {
    match: /^memory sink not configured for this session$/,
    key: "memory sink not configured for this session",
  },
  { match: /^memory_write failed: (.+)$/, key: "memory_write failed: $1" },
  {
    match: /^Unknown skill: "(.+)"\. Available skills: (.+)$/,
    key: 'Unknown skill: "$1". Available skills: $2',
  },
  {
    match: /^task board unavailable: no project state dir$/,
    key: "task board unavailable: no project state dir",
  },
  { match: /^task_board failed: (.+)$/, key: "task_board failed: $1" },
  { match: /^unknown action (.+)$/, key: "unknown action $1" },
  { match: /^unknown task (.+)$/, key: "unknown task $1" },
  { match: /^create requires `title`$/, key: "create requires `title`" },
  { match: /^claim requires `id`$/, key: "claim requires `id`" },
  { match: /^complete requires `id`$/, key: "complete requires `id`" },
  { match: /^get requires `id`$/, key: "get requires `id`" },
  {
    match: /^update requires `id` and `note`$/,
    key: "update requires `id` and `note`",
  },
  {
    match: /^plugin tool "(.+)" failed: (.+)$/,
    key: 'plugin tool "$1" failed: $2',
  },
  { match: /^tool (\S+) threw: (.+)$/s, key: "tool $1 threw: $2" },
  {
    match: /^harness_bridge: (.+) timed out after (.+)ms\.?$/,
    key: "harness_bridge: $1 timed out after $2ms.",
  },
  {
    match: /^failed to expand sandbox writable path$/,
    key: "failed to expand sandbox writable path",
  },
  {
    match: /^Already in (.+) mode; no switch needed\.$/,
    key: "Already in $1 mode; no switch needed.",
    kind: "raw",
    labelKey: "result",
  },
  { match: /^\(empty MCP response\)$/, key: "(empty MCP response)" },
  {
    match: /^Background dispatch is not available in this context; run the task$/,
    key: "Background dispatch is not available in this context; run the task",
  },
  {
    match: /^No tasks to run \(CSV had no data rows or tasks array was empty\)\.$/,
    key: "No tasks to run (CSV had no data rows or tasks array was empty).",
  },
  {
    match: /^`get_prompt` requires `server` and `name`\. Run action:"list_prompts" first\.$/,
    key: '`get_prompt` requires `server` and `name`. Run action:"list_prompts" first.',
  },
  {
    match: /^`read_resource` requires `server` and `uri`\. Run action:"list_resources" first\.$/,
    key: '`read_resource` requires `server` and `uri`. Run action:"list_resources" first.',
  },
  {
    match: /^subagent runner not configured for this session$/,
    key: "subagent runner not configured for this session",
  },
  { match: /^team run failed: (.+)$/, key: "team run failed: $1" },
  {
    match: /^image is still (.+) bytes after downscale(?: \(> .+ limit\))?\.?$/,
    key: "image is still $1 bytes after downscale",
  },

  // --- capability / environment failures ---
  {
    match: /^ripgrep is required for (glob|search); the packaged binary is missing or failed its integrity check$/,
    key: "ripgrep is required for $1; the packaged binary is missing or failed its integrity check",
  },
  {
    match: /^malformed glob pattern "(.+?)": ([\s\S]+)$/,
    key: 'malformed glob pattern "$1": $2',
  },
  {
    match: /^malformed include glob "(.+?)": ([\s\S]+)$/,
    key: 'malformed include glob "$1": $2',
  },
  {
    match: /^invalid pattern: ([\s\S]+)$/,
    key: "invalid pattern: $1",
  },
  {
    match: /^grep timed out after (\d+)ms[\s\S]*$/,
    key: "grep timed out after $1ms",
  },
  {
    match: /^grep aborted$/,
    key: "grep aborted",
  },
  {
    match: /^permission denied for tool (\S+): ([\s\S]+)$/,
    key: "Permission denied for tool $1: $2",
  },
  {
    match: /^The user denied `(.+?)` and stopped the turn\.$/,
    key: "The user denied $1 and stopped the turn.",
  },
  {
    match: /^refusing to read device\/special path: ([\s\S]+)$/,
    key: "refusing to read device/special path: $1",
  },
  {
    match: /^PDF too large: ([\s\S]+)$/,
    key: "PDF too large: $1",
  },
  {
    match: /^PDF is ([\s\S]+) bytes \(> ([\s\S]+) limit\)\.$/,
    key: "PDF is $1 bytes (> $2 limit).",
  },
  {
    match: /^unsupported format "(.+?)"\. Accepted: ([\s\S]+)$/,
    key: 'unsupported format "$1". Accepted: $2',
  },
  {
    match: /^write_file failed: ([\s\S]+)$/,
    key: "write_file failed: $1",
  },
  {
    match: /^edit_file failed: ([\s\S]+)$/,
    key: "edit_file failed: $1",
  },
  {
    match: /^notebook_edit failed: ([\s\S]+)$/,
    key: "notebook_edit failed: $1",
  },
  {
    match: /^cell_index (\d+) out of range for insert \(notebook has (\d+) cells, valid insert range 0\.\.(\d+)\)$/,
    key: "cell_index $1 out of range for insert (notebook has $2 cells, valid insert range 0..$3)",
  },
  {
    match: /^job (\S+) belongs to a different agent and cannot be accessed from here$/,
    key: "job $1 belongs to a different agent and cannot be accessed from here",
  },
  {
    match: /^job (\S+) has no writable stdin \(it was restored after a restart, or the process closed stdin\)$/,
    key: "job $1 has no writable stdin (it was restored after a restart, or the process closed stdin)",
  },
  {
    match: /^failed to write to stdin of job (\S+): ([\s\S]+)$/,
    key: "failed to write to stdin of job $1: $2",
  },
  {
    match: /^api_request refused: ([\s\S]+)$/,
    key: "api_request refused: $1",
  },
  {
    match: /^api_request failed: ([\s\S]+)$/,
    key: "api_request failed: $1",
  },
  {
    match: /^api_request ([\s\S]+)$/,
    key: "api_request $1",
  },
  {
    match: /^artifact (publish|update|delete) failed: ([\s\S]+)$/,
    key: "artifact $1 failed: $2",
  },
  {
    match: /^session (\S+) is empty or unknown$/,
    key: "session $1 is empty or unknown",
  },
  {
    match: /^cannot read session (\S+)$/,
    key: "cannot read session $1",
  },
  {
    match: /^session (\S+) has no messages$/,
    key: "session $1 has no messages",
  },
  {
    match: /^no turn (\d+) [\s\S]*session has (\d+) turns$/,
    key: "no turn $1 in this session (it has $2 turns)",
  },
  {
    match: /^code_mode timed out after (\d+)ms$/,
    key: "code_mode timed out after $1ms",
  },
  {
    match: /^code_mode exceeded its instruction budget$/,
    key: "code_mode exceeded its instruction budget",
  },
  {
    match: /^code_mode subprocess exited without a result$/,
    key: "code_mode subprocess exited without a result",
  },
  {
    match: /^browser error \((\S+)\): ([\s\S]+)$/,
    key: "browser error ($1): $2",
  },
  {
    match: /^browser error: ([\s\S]+)$/,
    key: "browser error: $1",
  },
  {
    match: /^browser automation is disabled\.[\s\S]*$/,
    key: "browser automation is disabled. Enable it explicitly with `browser.enabled: true` in the CodePilot config.",
  },
  {
    match: /^browser_(open|navigate) refused: ([\s\S]+)$/,
    key: "browser_$1 refused: $2",
  },
  {
    match: /^video generation is not configured\.[\s\S]*$/,
    key: "video generation is not configured. Set `videoGen.baseURL` and `videoGen.apiKey` in your CodePilot config.",
  },
  {
    match: /^No MCP prompts match "(.+?)"\. Omit `query` to list all\.$/,
    key: 'No MCP prompts match "$1". Omit `query` to list all.',
  },
  {
    match: /^No MCP resources match "(.+?)"\. Omit `query` to list all\.$/,
    key: 'No MCP resources match "$1". Omit `query` to list all.',
  },
  {
    match: /^No MCP tools match "(.+?)"\. Omit `query` to list all\.([\s\S]*)$/,
    key: 'No MCP tools match "$1". Omit `query` to list all.$2',
  },
  {
    match: /^No tools match "(.+?)"\. Omit `query` to list all\.$/,
    key: 'No tools match "$1". Omit `query` to list all.',
  },
  {
    match: /^`([^`]+)` requires `name`\. Run action:"list" first\.$/,
    key: '`$1` requires `name`. Run action:"list" first.',
  },
  // --- schedule tool validation ---
  {
    match: /^(pause|resume|remove) requires id$/,
    key: "$1 requires id",
  },
  {
    match: /^no scheduled task with id (\S+)$/,
    key: "no scheduled task with id $1",
  },
  {
    match: /^create requires prompt or shell_command$/,
    key: "create requires prompt or shell_command",
  },
  {
    match: /^shell_command tasks deliver nowhere[\s\S]*$/,
    key: "shell_command tasks deliver nowhere — drop delivery",
  },
  {
    match: /^unknown timezone: ([\s\S]+)$/,
    key: "unknown timezone: $1",
  },
  {
    match: /^unparseable time: ([\s\S]+)$/,
    key: "unparseable time: $1",
  },
  {
    match: /^ISO\/relative times only apply to kind=once$/,
    key: "ISO/relative times only apply to kind=once",
  },
  {
    match: /^kind=once needs at [\s\S]*$/,
    key: 'kind=once needs at ("HH:MM", ISO, or "in …")',
  },
  {
    match: /^kind=(\S+) needs at as "HH:MM"$/,
    key: 'kind=$1 needs at as "HH:MM"',
  },
  {
    match: /^kind=weekly needs daysOfWeek [\s\S]*$/,
    key: "kind=weekly needs daysOfWeek (0 = Sunday — 6 = Saturday)",
  },
  {
    match: /^kind=interval needs every [\s\S]*$/,
    key: 'kind=interval needs every (e.g. "30 minutes")',
  },
  {
    match: /^unparseable duration: ([\s\S]+)$/,
    key: "unparseable duration: $1",
  },
  {
    match: /^malformed cron expression: ([\s\S]+)$/,
    key: "malformed cron expression: $1",
  },
  {
    match: /^kind=cron needs a cron expression$/,
    key: "kind=cron needs a cron expression",
  },
  {
    match: /^unparseable endsAt: ([\s\S]+)$/,
    key: "unparseable endsAt: $1",
  },
  {
    match: /^interval must be at least 1 minute$/,
    key: "interval must be at least 1 minute",
  },
  {
    match: /^no (\S+)\+ diagnostics in ([\s\S]+)$/,
    key: "no $1+ diagnostics in $2",
  },
  {
    match: /^diagnostics are not available in this host[\s\S]*$/,
    key: "diagnostics are not available in this host — no IDE or language server answered. Use `bash` to run the type-checker / linter directly (e.g. `tsc --noEmit`, `eslint .`).",
  },
  {
    match: /^unknown dependency task ([\s\S]+)$/,
    key: "unknown dependency task $1",
  },
  {
    match: /^task (\S+) is already claimed by ([\s\S]+)$/,
    key: "task $1 is already claimed by $2",
  },
  {
    match: /^task (\S+) is already done$/,
    key: "task $1 is already done",
  },
  {
    match: /^task (\S+) is blocked by unfinished dependencies: ([\s\S]+)$/,
    key: "task $1 is blocked by unfinished dependencies: $2",
  },
  {
    match: /^task (\S+) is not claimed by you$/,
    key: "task $1 is not claimed by you",
  },
  {
    match: /^task (\S+) is not claimed$/,
    key: "task $1 is not claimed",
  },
  {
    match: /^create requires title$/,
    key: "create requires title",
  },
];

/** First-line / prefix templates where a stable English head is followed by hints. */
function localizeByPrefix(raw: string, t: (key: string) => string): ToolResultDisplay | null {
  const first = raw.split("\n")[0] ?? raw;
  const rest = raw.slice(first.length); // keep leading \n + hint lines

  const enoent = /^ENOENT: (.+) \((.+)\)$/.exec(first);
  if (enoent) {
    return {
      text: t("ENOENT: $1 ($2)").replace("$1", enoent[1]!).replace("$2", enoent[2]!) + rest,
      kind: "harness_error",
      labelKey: "error",
    };
  }

  if (raw.includes("\n\n[sandbox] Write blocked by the OS jail")) {
    const head = raw.split("\n\n[sandbox] Write blocked by the OS jail")[0] ?? raw;
    return {
      text: `${head}\n\n${t("The sandbox blocked a write outside the allowed folders.")}`,
      kind: "harness_error",
      labelKey: "error",
    };
  }
  if (raw.includes("\n\n[sandbox] This looks like a network failure caused by the OS jail")) {
    const head = raw.split("\n\n[sandbox] This looks like a network failure caused by the OS jail")[0] ?? raw;
    return {
      text: `${head}\n\n${t("The sandbox blocked network access for this command.")}`,
      kind: "harness_error",
      labelKey: "error",
    };
  }

  const reformatted = /^(.+?) was reformatted by (.+?); re-read it before editing text you have not seen since\.\s*$/.exec(first);
  if (reformatted) {
    return {
      text: t("$PATH was reformatted by $TOOL.").replace("$PATH", reformatted[1]!).replace("$TOOL", reformatted[2]!) + rest,
      kind: "raw",
      labelKey: "result",
    };
  }

  const tooLarge = /^file too large: (.+) is (.+) bytes /.exec(first);
  if (tooLarge) {
    return {
      text: t("file too large: $1 is $2 bytes (over read limit). Use a tighter window or raise maxReadBytes.")
        .replace("$1", tooLarge[1]!)
        .replace("$2", tooLarge[2]!),
      kind: "harness_error",
      labelKey: "error",
    };
  }

  if (raw.startsWith("delivery_root: refusing write to ")) {
    const m = /^delivery_root: refusing write to (.+)\.?$/.exec(first.trim());
    if (m) {
      const roots = /^This task's delivery roots are:\n([\s\S]*?)(?:\nPut intentional|\n*$)/.exec(rest.replace(/^\n/, ""));
      const header = t("Could not write $PATH: it is outside this task's allowed folders.").replace("$PATH", m[1]!);
      return {
        text: roots ? `${header}\n${roots[1]!.trimEnd()}` : header,
        kind: "harness_error",
        labelKey: "error",
      };
    }
  }

  // Refused: … family (task nesting / harness_bridge depth)
  if (first.startsWith("unknown job: ")) {
    const m = /^unknown job: ([^.\s]+)\.?([\s\S]*)$/.exec(first);
    if (m) {
      return {
        text: t("unknown job: $1").replace("$1", m[1]!) + m[2]! + rest,
        kind: "harness_error",
        labelKey: "error",
      };
    }
  }

  if (first.startsWith("Refused: ")) {
    return {
      text: t("Refused: $1").replace("$1", first.slice("Refused: ".length)) + rest,
      kind: "harness_error",
      labelKey: "error",
    };
  }

  return null;
}

function applyRule(raw: string, rule: Rule, t: (key: string) => string): ToolResultDisplay | null {
  const m = rule.match.exec(raw);
  if (!m) return null;
  let out = t(rule.key);
  // Fill $1..$9 from captures (and keep $TOOL/$REASON aliases if still present).
  for (let i = 1; i < m.length; i++) {
    const cap = m[i] ?? "";
    out = out.replaceAll(`$${i}`, cap);
  }
  // Named placeholders used by a few shared i18n keys.
  if (m[1] !== undefined) {
    out = out.replaceAll("$TOOL", m[1]).replaceAll("$REASON", m[1]).replaceAll("$PATH", m[1]);
  }
  return {
    text: out,
    kind: rule.kind ?? "harness_error",
    labelKey: rule.labelKey ?? "error",
  };
}

/**
 * Map a tool_result body for UI. `translate` is usually `t` from i18n;
 * TUI can pass the identity function to keep English keys as display text.
 */
const FENCE_LINE = /^\s*```(?:json)?[ \t]*$/;
const OMISSION_LINE = /^\[\.\.\. .*omitted/;

function isScalarValue(v: unknown): boolean {
  return v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function scalarLine(v: unknown, max = 160): string {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : String(v);
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

/** `key: value` for scalars, `N items` for arrays — never braces or quoted keys. */
function flattenJson(value: unknown, prefix: string, out: string[], depth: number, max: number): void {
  if (out.length >= max) return;
  if (Array.isArray(value)) {
    if (value.length === 0) {
      out.push(`${prefix}: (empty)`);
      return;
    }
    if (value.every(isScalarValue)) {
      for (const v of value) {
        if (out.length >= max) return;
        out.push(`${prefix}: ${scalarLine(v)}`);
      }
      return;
    }
    out.push(`${prefix}: ${value.length} items`);
    if (depth < 1) {
      for (const [i, v] of value.entries()) {
        flattenJson(v, `${prefix}[${i}]`, out, depth + 1, max);
        if (out.length >= max) return;
      }
    }
    return;
  }
  if (isScalarValue(value)) {
    out.push(`${prefix}: ${scalarLine(value)}`);
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (out.length >= max) return;
      const key = prefix ? `${prefix}.${k}` : k;
      if (isScalarValue(v)) out.push(`${key}: ${scalarLine(v)}`);
      else if (Array.isArray(v)) flattenJson(v, key, out, depth, max);
      else if (depth < 1) flattenJson(v, key, out, depth + 1, max);
      else out.push(`${key}: …`);
    }
  }
}

function unquoteJson(s: string): string {
  return s.replace(/\\"/g, '"').replace(/\\\\/g, "\\").replace(/\\n/g, " ").replace(/\\t/g, " ").trim();
}

/** Drop the wrapping quotes of a JSON string value; a cut value keeps its text. */
function stripQuotes(s: string): string {
  if (!s.startsWith('"')) return s;
  const end = s.endsWith('"') ? s.length - 1 : s.length;
  return s.slice(1, end);
}

/**
 * Read a JSON body that did not parse — usually because the spill cut it in
 * half. Keeps the indentation the pretty-printer produced and drops the
 * punctuation that made it read like a data dump.
 */
function salvageJson(lines: readonly string[], max: number): string[] {
  const out: string[] = [];
  for (const raw of lines) {
    if (out.length >= max) break;
    const indent = /^[ \t]*/.exec(raw)?.[0] ?? "";
    const line = raw.trim().replace(/,$/, "");
    if (line === "" || /^[[\]{}]+$/.test(line) || line === "---") continue;
    const kv = /^"((?:[^"\\]|\\.)*)"\s*:\s*(.*)$/.exec(line);
    if (kv) {
      const value = kv[2]!.replace(/,$/, "").trim();
      const key = unquoteJson(kv[1]!);
      if (value === "" || /^[[{]$/.test(value)) out.push(`${indent}${key}:`);
      else out.push(`${indent}${key}: ${scalarLine(unquoteJson(stripQuotes(value)))}`);
      continue;
    }
    const item = /^"((?:[^"\\]|\\.)*)"$/.exec(line);
    out.push(`${indent}${item ? scalarLine(unquoteJson(item[1]!)) : line}`);
  }
  return out;
}

function emitBlock(lines: readonly string[], out: string[], max: number): void {
  if (lines.length === 0) return;
  const body = lines.join("\n").trim();
  if (body !== "" && /^[[{]/.test(body)) {
    try {
      flattenJson(JSON.parse(body) as unknown, "", out, 0, max);
      return;
    } catch {
      /* cut off — salvaged below */
    }
  }
  out.push(...salvageJson(lines, max));
}

/**
 * Flatten the JSON a sub-agent reported as its findings.
 *
 * Sub-agents often answer with a structured object even when `output_schema`
 * was not set, so the parent's `task` result carries `{ "repo": … }` as text —
 * braces and quoted keys in the transcript read as a formatting bug. Each
 * complete JSON block (fenced, or the bare object a single-task result appends)
 * becomes `key: value`. Applied to `task`/`team` only: a `read_file` of a
 * `.json` file must stay verbatim.
 */
export function collapseStructuredReport(text: string, max = 40): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const hasFence = lines.some((l) => FENCE_LINE.test(l));
  if (!hasFence && !/^[[{]/.test(text.trim())) return text;

  const out: string[] = [];
  let block: string[] | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (block) {
      if (FENCE_LINE.test(line)) {
        emitBlock(block, out, max);
        block = null;
        continue;
      }
      // The spill cut the body: salvage what is left, keep the pointer.
      if (OMISSION_LINE.test(trimmed)) {
        emitBlock(block, out, max);
        block = null;
        out.push(trimmed);
        continue;
      }
      block.push(line);
      continue;
    }
    if (FENCE_LINE.test(line)) {
      block = [];
      continue;
    }
    out.push(line);
  }
  if (block !== null) emitBlock(block, out, max);
  return out.join("\n");
}

const SUBAGENT_REPORT_TOOLS = new Set(["task", "task_batch", "task_team", "team"]);

export function formatToolResultForDisplay(
  content: string | undefined,
  opts: {
    status?: "ok" | "error" | "running" | "streaming";
    translate: (key: string) => string;
    /** Tool name, so a `task` report can be summarised rather than dumped. */
    toolName?: string;
  },
): ToolResultDisplay {
  const t = opts.translate;
  const raw = content ?? "";
  const interrupted = classifyInterruptedResult(raw);
  if (interrupted) {
    return {
      text: t(interruptedResultKey(interrupted)),
      kind: "interrupted",
      labelKey: "interrupted",
    };
  }

  // Mechanism-facing guidance rewritten for the user: the full English text
  // is for the model (it steers behavior); the user needs a one-line,
  // localized account of what happened to THEIR command.
  if (raw.startsWith("doom_loop:")) {
    return {
      text: t("Repetition detected — the model was reminded to use the results it already has and move on"),
      kind: "harness_error",
      labelKey: "error",
    };
  }
  if (raw.startsWith("This tool call never started: an earlier write/execute call")) {
    return {
      text: t(
        "This call never ran: an earlier write in the same batch failed, so the remaining calls were cancelled for safety. The agent has been told to re-issue what still matters.",
      ),
      kind: "harness_error",
      labelKey: "error",
    };
  }

  const writeGuard = localizeWriteGuard(raw, t);
  if (writeGuard !== null) {
    return { text: writeGuard, kind: "harness_error", labelKey: "error" };
  }

  const editLocalized = localizeEditFileResult(raw, t);
  if (editLocalized !== null) {
    return { text: editLocalized, kind: "harness_error", labelKey: "error" };
  }

  const applyLocalized = localizeApplyPatchResult(raw, t);
  if (applyLocalized !== null) {
    return { text: applyLocalized, kind: "harness_error", labelKey: "error" };
  }

  // agent-tools form (with Fix footer) and executeLeaf form (issues only)
  const invalidFull = /^invalid arguments for tool (\S+):\n([\s\S]*?)\nFix the arguments and call the tool again\.?\s*$/.exec(raw);
  if (invalidFull) {
    const header = t("Invalid arguments for tool $TOOL:").replace("$TOOL", invalidFull[1]!);
    const footer = t("Fix the arguments and call the tool again.");
    return {
      text: `${header}\n${invalidFull[2]!.trimEnd()}\n${footer}`,
      kind: "harness_error",
      labelKey: "error",
    };
  }
  const invalidShort = /^invalid arguments for tool (\S+):\n([\s\S]+)$/.exec(raw);
  if (invalidShort) {
    const header = t("Invalid arguments for tool $TOOL:").replace("$TOOL", invalidShort[1]!);
    return {
      text: `${header}\n${invalidShort[2]!.trimEnd()}`,
      kind: "harness_error",
      labelKey: "error",
    };
  }

  if (raw.startsWith(TRUNCATED_CALL_PREFIX)) {
    return {
      text: t("Tool call truncated by output limit — not executed. For large files, split content into chunks with write_file and append: true."),
      kind: "harness_error",
      labelKey: "error",
    };
  }

  if (raw.startsWith(MALFORMED_CALL_PREFIX)) {
    return {
      text: t("Tool call arguments were not valid JSON — not executed. Re-issue with valid JSON."),
      kind: "harness_error",
      labelKey: "error",
    };
  }

  const declined = /^The user declined `([^`]+)` and left this instruction: ([\s\S]+)$/.exec(raw);
  if (declined) {
    const body = declined[2]!.replace(/\nFollow it instead of re-issuing the same call\.\s*$/, "").trim();
    return {
      text: t("User declined $TOOL: $REASON").replace("$TOOL", declined[1]!).replace("$REASON", body),
      kind: "harness_error",
      labelKey: "error",
    };
  }

  // Prefix / first-line localizers for messages that append dynamic hints.
  const prefixHit = localizeByPrefix(raw, t);
  if (prefixHit) return prefixHit;

  for (const rule of RESULT_RULES) {
    const hit = applyRule(raw, rule, t);
    if (hit) return hit;
  }

  if (raw === "") {
    return {
      text: t("(no output)"),
      kind: "raw",
      labelKey: opts.status === "error" ? "error" : "result",
    };
  }

  // A `task`/`team` report embeds each sub-agent's findings, which are often a
  // JSON object rather than prose. Flatten it before the <pre> sees it.
  const collapsed = opts.toolName !== undefined && SUBAGENT_REPORT_TOOLS.has(opts.toolName) ? collapseStructuredReport(raw) : raw;

  return {
    text: collapsed,
    kind: "raw",
    labelKey: opts.status === "error" ? "error" : "result",
  };
}

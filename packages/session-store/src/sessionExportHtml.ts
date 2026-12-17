// Self-contained HTML session export. One file, inline
// CSS, zero network dependencies, native <details> collapsing instead of a
// 2000-line interactive template.js — the shareable-artifact value without the
// app-in-a-file complexity.
//
// Security invariant: every byte of session content is untrusted (model output
// can carry HTML/JS). ALL dynamic text passes escapeHtml BEFORE any markdown
// transform, and the transforms only introduce tags whose attributes we fully
// control. Link hrefs are scheme-allowlisted (http/https) — javascript: URLs
// must never survive rendering.

import type { Event } from "@codepilot/contracts/events.js";

/** Strip ANSI escape sequences — terminal colors mean nothing in static HTML
 * Scope decision: strip rather than colour-convert, documented. */
function stripAnsi(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI stripping is the purpose of this regex
  return s.replace(/\x1b\[[0-9;]*[A-Za-z]|\x1b\][^\x07]*\x07/g, "");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Render a markdown subset on ALREADY-escaped text: fenced code, inline code,
 * bold, italic, headers, lists, scheme-allowlisted links. Input must be
 * escapeHtml output — transforms never unescape. */
function renderMarkdownLite(escaped: string): string {
  // Fenced code blocks first (they swallow everything inside verbatim).
  const blocks: string[] = [];
  let text = escaped.replace(/```(\w*)\n([\s\S]*?)```/g, (_m, lang: string, body: string) => {
    blocks.push(`<pre class="code"><code>${body.replace(/\n$/, "")}</code></pre>`);
    return `\x00B${blocks.length - 1}\x00`;
  });
  const inline: string[] = [];
  text = text.replace(/`([^`\n]+)`/g, (_m, body: string) => {
    inline.push(`<code class="inline">${body}</code>`);
    return `\x00I${inline.length - 1}\x00`;
  });
  // Block-level structure line by line.
  const lines = text.split("\n");
  const out: string[] = [];
  let inList = false;
  const inlineFmt = (s: string): string =>
    s
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  for (const line of lines) {
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      if (inList) { out.push("</ul>"); inList = false; }
      const level = Math.min(h[1]!.length + 1, 6);
      out.push(`<h${level}>${inlineFmt(h[2]!)}</h${level}>`);
      continue;
    }
    const li = line.match(/^\s*[-*]\s+(.*)$/);
    if (li) {
      if (!inList) { out.push("<ul>"); inList = true; }
      out.push(`<li>${inlineFmt(li[1]!)}</li>`);
      continue;
    }
    if (inList) { out.push("</ul>"); inList = false; }
    if (line.trim() === "") { out.push(""); continue; }
    out.push(`<p>${inlineFmt(line)}</p>`);
  }
  if (inList) out.push("</ul>");
  // Restore protected regions AFTER inline formatting so their contents are
  // never re-interpreted as markdown.
  // Non-digit sentinels: digits inside restored code (const x = 1) must not
  // be re-matched by a later restoration pass.
  return out
    .join("\n")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL sentinel framing is the mechanism being matched
    .replace(/\x00B(\d+)\x00/g, (_m, i: string) => blocks[Number(i)] ?? _m)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL sentinel framing is the mechanism being matched
    .replace(/\x00I(\d+)\x00/g, (_m, i: string) => inline[Number(i)] ?? _m);
}

const CSS = `
:root { color-scheme: dark; }
body { margin: 0; background: #0d1117; color: #e6edf3; font: 15px/1.6 -apple-system, "Segoe UI", sans-serif; }
.wrap { max-width: 880px; margin: 0 auto; padding: 32px 24px 96px; }
header.meta { border-bottom: 1px solid #30363d; padding-bottom: 16px; margin-bottom: 24px; color: #8b949e; font-size: 13px; }
header.meta h1 { color: #e6edf3; font-size: 20px; margin: 0 0 8px; }
.turn { margin: 28px 0; }
.speaker { font-size: 12px; font-weight: 600; letter-spacing: .06em; text-transform: uppercase; margin-bottom: 6px; }
.speaker.user { color: #58a6ff; }
.speaker.assistant { color: #3fb950; }
.speaker .when, .speaker .model { color: #6e7681; font-weight: 400; text-transform: none; margin-left: 8px; }
pre.code, pre.toolio { background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 12px 14px; overflow-x: auto; font: 13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
code.inline { background: #161b22; border-radius: 4px; padding: 1px 5px; font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; }
details { border: 1px solid #30363d; border-radius: 6px; margin: 10px 0; background: #0d1117; }
details summary { cursor: pointer; padding: 8px 12px; color: #8b949e; font-size: 13px; user-select: none; }
details summary:hover { color: #e6edf3; }
details .body { padding: 4px 14px 12px; border-top: 1px solid #21262d; }
details.error summary { color: #f85149; }
details.thinking summary { color: #d29922; }
a { color: #58a6ff; }
p { margin: 8px 0; }
ul { margin: 8px 0; padding-left: 24px; }
h2, h3, h4, h5, h6 { margin: 14px 0 6px; }
`;

/** Render the session events to a self-contained HTML document. Mirrors
 * renderMarkdownTranscript semantics: turns with speaker/model/time, thinking
 * and tool IO in collapsible details, tool results truncated at 1500 chars. */
export function renderHtmlTranscript(events: Event[], id: string): string {
  const parts: string[] = [];
  parts.push(
    "<!DOCTYPE html>",
    '<html lang="en"><head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>Session ${escapeHtml(id)}</title>`,
    `<style>${CSS}</style>`,
    "</head><body><div class=\"wrap\">",
  );
  const first = events.find((e) => e.cwd || e.gitBranch || e.version);
  const metaBits: string[] = [];
  if (first?.cwd) metaBits.push(`cwd: ${escapeHtml(first.cwd)}`);
  if (first?.gitBranch) metaBits.push(`branch: ${escapeHtml(first.gitBranch)}`);
  if (first?.version) metaBits.push(`core: ${escapeHtml(first.version)}`);
  parts.push(
    '<header class="meta">',
    `<h1>Session ${escapeHtml(id)}</h1>`,
    `<div>Exported at ${new Date().toISOString()}${metaBits.length ? " · " + metaBits.join(" · ") : ""}</div>`,
    "</header>",
  );
  let msgIdx = 0;
  for (const e of events) {
    if (e.type !== "message") continue;
    msgIdx++;
    const when = e.ts ? `<span class="when">${new Date(e.ts).toISOString()}</span>` : "";
    const model = e.model ? `<span class="model">${escapeHtml(e.model)}</span>` : "";
    const cls = e.role === "user" ? "user" : "assistant";
    parts.push(
      '<section class="turn">',
      `<div class="speaker ${cls}">${e.role === "user" ? "User" : "Assistant"}${when}${model}</div>`,
    );
    for (const b of e.content) {
      if (b.type === "reasoning") {
        parts.push(
          '<details class="thinking"><summary>Thinking</summary><div class="body">',
          `<pre class="toolio">${escapeHtml(b.text.trim())}</pre>`,
          "</div></details>",
        );
      } else if (b.type === "text") {
        parts.push(renderMarkdownLite(escapeHtml(b.text.trim())));
      } else if (b.type === "tool_use") {
        parts.push(
          `<details><summary>tool call: ${escapeHtml(b.name)}</summary><div class="body">`,
          `<pre class="toolio">${escapeHtml(JSON.stringify(b.input ?? {}, null, 2))}</pre>`,
          "</div></details>",
        );
      } else if (b.type === "tool_result") {
        const c = b.content.length > 1500
          ? b.content.slice(0, 1500) + `\n\n[...truncated ${b.content.length - 1500} chars]`
          : b.content;
        parts.push(
          `<details class="${b.isError ? "error" : ""}"><summary>tool result${b.isError ? " (error)" : ""}${b.artifactRef ? ` · artifact ${escapeHtml(b.artifactRef)}` : ""}</summary><div class="body">`,
          `<pre class="toolio">${escapeHtml(stripAnsi(c))}</pre>`,
          "</div></details>",
        );
      }
    }
    parts.push("</section>");
  }
  parts.push("</div></body></html>");
  return parts.join("\n");
}

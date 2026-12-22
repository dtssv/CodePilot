// Synthetic benchmark corpus. Everything is generated in memory — benchmarks
// never read real user state, never write outside os temp, and produce
// realistic shapes rather than degenerate repeated bytes (a corpus of one
// repeated line flatters caches and branch predictors into meaningless
// numbers).

/** Deterministic PRNG (mulberry32) — corpus shape must be identical across
 * runs for before/after comparisons to mean anything. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = (
  "the quick brown fox jumps over lazy dog agent session tool result bash read_file write_file " +
  "error handling retry backoff stream chunk token budget compaction summary workspace artifact " +
  "function return value import export const let async await promise resolve reject class extends " +
  "permission sandbox trust audit redaction transcript projection runtime plugin worker isolated"
).split(" ");

function words(rand, n) {
  const parts = [];
  for (let i = 0; i < n; i++) parts.push(WORDS[Math.floor(rand() * WORDS.length)]);
  return parts.join(" ");
}

/** A synthetic session of `lines` JSONL events: interleaved user/assistant
 * messages, tool calls and tool results with realistic size spread. Returns
 * the lines as an array of strings (each one JSON, no trailing newline). */
export function syntheticSessionLines(lines = 5000, seed = 42) {
  const rand = rng(seed);
  const out = [];
  for (let i = 0; i < lines; i++) {
    const kind = rand();
    let ev;
    if (kind < 0.25) {
      ev = {
        type: "message",
        id: `msg_${i}`,
        role: "user",
        content: [{ type: "text", text: words(rand, 20 + Math.floor(rand() * 60)) }],
        ts: 1700000000000 + i,
      };
    } else if (kind < 0.5) {
      ev = {
        type: "message",
        id: `msg_${i}`,
        role: "assistant",
        content: [{ type: "text", text: words(rand, 40 + Math.floor(rand() * 200)) }],
        ts: 1700000000000 + i,
      };
    } else if (kind < 0.75) {
      ev = {
        type: "tool_call",
        id: `call_${i}`,
        name: ["bash", "read_file", "write_file", "grep"][Math.floor(rand() * 4)],
        input: { command: words(rand, 8), path: `/workspace/src/mod${i % 40}.ts` },
        ts: 1700000000000 + i,
      };
    } else {
      const big = rand() < 0.1;
      ev = {
        type: "tool_result",
        toolCallId: `call_${i - 1}`,
        name: "bash",
        content: words(rand, big ? 3000 : 30 + Math.floor(rand() * 120)),
        isError: rand() < 0.05,
        ts: 1700000000000 + i,
      };
    }
    out.push(JSON.stringify(ev));
  }
  return out;
}

/** Representative text blobs for tokenizer benchmarks: short (tool input
 * size), medium (file/page size), long (large tool output). Mixes prose,
 * code-shaped punctuation and some CJK — the heuristic is character-class
 * sensitive, so a uniform corpus would measure one branch only. */
export function tokenizerCorpus(seed = 7) {
  const rand = rng(seed);
  const make = (targetChars) => {
    const parts = [];
    let len = 0;
    while (len < targetChars) {
      const r = rand();
      if (r < 0.6) {
        const w = words(rand, 12) + "\n";
        parts.push(w);
        len += w.length;
      } else if (r < 0.85) {
        const c = `export function f${parts.length}(a${parts.length}, b) { return a${parts.length} + b * ${Math.floor(rand() * 100)}; }\n`;
        parts.push(c);
        len += c.length;
      } else {
        const z = "压缩与投影的上下文预算估计需要逐字符扫描。";
        parts.push(z);
        len += z.length;
      }
    }
    return parts.join("");
  };
  return {
    short: make(400),
    medium: make(20_000),
    long: make(400_000),
  };
}

/** Large tool-output-shaped text for truncation/redaction benchmarks, with
 * line structure (truncation is line-oriented) and a few secret-shaped
 * needles (redaction scans for them). */
export function toolOutputCorpus(lines = 8000, seed = 13) {
  const rand = rng(seed);
  const out = [];
  for (let i = 0; i < lines; i++) {
    if (i % 500 === 499) {
      out.push(`line ${i}: token=sk-ant-api03-${Math.floor(rand() * 1e10)}AAbbcc in output`);
    } else {
      out.push(`line ${i}: ${words(rand, 10 + Math.floor(rand() * 20))}`);
    }
  }
  return out.join("\n");
}

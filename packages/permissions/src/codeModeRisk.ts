// Static capability profile for `code_mode` scripts. Used to classify the
// container approval card and to scope "always allow" grants to scripts with
// the same detected effect profile instead of every code_mode call. This is a
// conservative best-effort scanner: dynamic/aliased helper calls mark the
// script opaque so it can never be blanket-approved.

export type CodeModeCapability = "read" | "write" | "shell" | "network" | "store" | "agents" | "llm" | "tools";

const CAPABILITY_ORDER: readonly CodeModeCapability[] = ["read", "write", "shell", "network", "store", "agents", "llm", "tools"];

const CAPABILITY_LABELS: Record<CodeModeCapability, string> = {
  read: "file reads",
  write: "file writes",
  shell: "shell commands",
  network: "network",
  store: "session store",
  agents: "sub-agents",
  llm: "model calls",
  tools: "deferred tools",
};

const HELPER_CAPABILITIES: Record<string, CodeModeCapability> = {
  readFile: "read",
  grep: "read",
  glob: "read",
  ls: "read",
  readArtifact: "read",
  writeFile: "write",
  editFile: "write",
  bash: "shell",
  fetch: "network",
  store: "store",
  load: "store",
  agent: "agents",
  llm: "llm",
};

const TOOL_CAPABILITIES: Record<string, CodeModeCapability> = {
  read_file: "read",
  read_artifact: "read",
  read_image: "read",
  grep: "read",
  glob: "read",
  ls: "read",
  session_search: "read",
  write_file: "write",
  edit_file: "write",
  apply_patch: "write",
  notebook_edit: "write",
  memory_write: "write",
  schedule: "write",
  start_new_task: "write",
  bash: "shell",
  bash_output: "shell",
  bash_kill: "shell",
  write_stdin: "shell",
  api_request: "network",
  web_fetch: "network",
  web_search: "network",
  task: "agents",
  task_batch: "agents",
  task_team: "agents",
  harness_bridge: "agents",
};

const OPAQUE_IDENTIFIERS = new Set(["eval", "Function", "globalThis", "window", "self", "process", "import", "Reflect", "constructor"]);

interface Token {
  kind: "ident" | "string" | "punct" | "number";
  value: string;
  dynamic?: boolean | undefined;
}

function tokenize(code: string): { tokens: Token[]; opaque: boolean } {
  const tokens: Token[] = [];
  let i = 0;
  let opaque = false;

  const pushString = (value: string, dynamic = false) => {
    tokens.push({ kind: "string", value, ...(dynamic ? { dynamic: true } : {}) });
  };

  const previousAllowsRegex = (): boolean => {
    const prev = tokens[tokens.length - 1];
    if (!prev) return true;
    if (prev.kind === "punct") return !/[)\]}]/.test(prev.value);
    if (prev.kind === "ident") {
      return /^(return|throw|case|delete|void|typeof|in|instanceof|new|do|else|yield|await)$/.test(prev.value);
    }
    return false;
  };

  while (i < code.length) {
    const ch = code[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && code[i + 1] === "/") {
      i += 2;
      while (i < code.length && code[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end < 0) {
        opaque = true;
        break;
      }
      i = end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let value = "";
      i++;
      let closed = false;
      while (i < code.length) {
        const c = code[i]!;
        if (c === "\\") {
          const next = code[i + 1];
          if (next === undefined) break;
          if (next === "n") value += "\n";
          else if (next === "r") value += "\r";
          else if (next === "t") value += "\t";
          else value += next;
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          closed = true;
          break;
        }
        value += c;
        i++;
      }
      if (!closed) opaque = true;
      pushString(value);
      continue;
    }
    if (ch === "`") {
      let value = "";
      let dynamic = false;
      i++;
      let closed = false;
      while (i < code.length) {
        const c = code[i]!;
        if (c === "\\") {
          const next = code[i + 1];
          if (next === undefined) break;
          if (next === "n") value += "\n";
          else if (next === "r") value += "\r";
          else if (next === "t") value += "\t";
          else value += next;
          i += 2;
          continue;
        }
        if (c === "`") {
          i++;
          closed = true;
          break;
        }
        if (c === "$" && code[i + 1] === "{") {
          dynamic = true;
          i += 2;
          let depth = 1;
          while (i < code.length && depth > 0) {
            const inner = code[i]!;
            if (inner === "{") depth++;
            else if (inner === "}") depth--;
            else if (inner === "'" || inner === '"' || inner === "`") {
              const q = inner;
              i++;
              while (i < code.length) {
                if (code[i] === "\\") {
                  i += 2;
                  continue;
                }
                if (code[i] === q) break;
                i++;
              }
            }
            i++;
          }
          continue;
        }
        value += c;
        i++;
      }
      if (!closed) opaque = true;
      pushString(value, dynamic);
      continue;
    }
    if (ch === "/" && previousAllowsRegex()) {
      // Regex literal: skip to the closing unescaped slash outside [class].
      let inClass = false;
      i++;
      let closed = false;
      while (i < code.length) {
        const c = code[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          i++;
          closed = true;
          break;
        } else if (c === "\n") break;
        i++;
      }
      if (!closed) opaque = true;
      tokens.push({ kind: "punct", value: "/regex/" });
      while (i < code.length && /[a-z]/i.test(code[i]!)) i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let value = ch;
      i++;
      while (i < code.length && /[A-Za-z0-9_$]/.test(code[i]!)) {
        value += code[i]!;
        i++;
      }
      tokens.push({ kind: "ident", value });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let value = ch;
      i++;
      while (i < code.length && /[0-9A-Za-z_.]/.test(code[i]!)) {
        value += code[i]!;
        i++;
      }
      tokens.push({ kind: "number", value });
      continue;
    }
    // Keep two-char `?.` as separate punctuation; the scanner only needs ( . , etc.
    tokens.push({ kind: "punct", value: ch });
    i++;
  }
  return { tokens, opaque };
}

function hostFromUrlLiteral(raw: string): string | undefined {
  const value = raw.trim();
  if (!/^https?:\/\//i.test(value)) return undefined;
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host || undefined;
  } catch {
    return undefined;
  }
}

function callFirstStringArg(tokens: readonly Token[], openParen: number): Token | undefined {
  const first = tokens[openParen + 1];
  if (!first || first.kind !== "string") return undefined;
  // Only a bare string literal is a static first argument.
  const after = tokens[openParen + 2];
  if (after && !(after.kind === "punct" && (after.value === "," || after.value === ")"))) return undefined;
  return first;
}

function isMemberAccess(tokens: readonly Token[], index: number): boolean {
  const prev = tokens[index - 1];
  return prev?.kind === "punct" && prev.value === ".";
}

function isObjectPropertyKey(tokens: readonly Token[], index: number): boolean {
  const prev = tokens[index - 1];
  const next = tokens[index + 1];
  const objectBoundary = prev?.kind === "punct" && (prev.value === "{" || prev.value === ",");
  const accessorBoundary =
    prev?.kind === "ident" &&
    (prev.value === "get" || prev.value === "set") &&
    tokens[index - 2]?.kind === "punct" &&
    (tokens[index - 2]!.value === "{" || tokens[index - 2]!.value === ",");
  if (!objectBoundary && !accessorBoundary) return false;
  if (next?.kind === "punct" && next.value === ":") return true;
  if (next?.kind === "punct" && next.value === "(") {
    let depth = 0;
    for (let i = index + 1; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.kind === "punct" && token.value === "(") depth++;
      else if (token.kind === "punct" && token.value === ")") {
        depth--;
        if (depth === 0) {
          const after = tokens[i + 1];
          return after?.kind === "punct" && after.value === "{";
        }
      }
    }
  }
  return false;
}

function findCallUrlHost(tokens: readonly Token[], openParen: number): string | undefined {
  let depth = 0;
  for (let i = openParen; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === "punct" && t.value === "(") depth++;
    else if (t.kind === "punct" && t.value === ")") {
      depth--;
      if (depth === 0) break;
    }
    if (
      t.kind === "ident" &&
      (t.value === "url" || t.value === "URL") &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === ":" &&
      tokens[i + 2]?.kind === "string" &&
      !tokens[i + 2]?.dynamic
    ) {
      const host = hostFromUrlLiteral(tokens[i + 2]!.value);
      if (host) return host;
    }
  }
  return undefined;
}

export interface CodeModeScriptProfile {
  capabilities: CodeModeCapability[];
  hosts: string[];
  opaque: boolean;
  opaqueReason?: string | undefined;
  /** Canonical capability key used by `code_mode(caps:...)` rules. */
  key: string;
  /** Human-readable, localizable effect summary. */
  summary: string;
}

export function analyzeCodeModeScriptSource(code: string): CodeModeScriptProfile {
  const { tokens, opaque: lexerOpaque } = tokenize(code);
  const capabilities = new Set<CodeModeCapability>();
  const hosts = new Set<string>();
  let opaque = lexerOpaque;
  let opaqueReason: string | undefined = lexerOpaque ? "unterminated literal or comment" : undefined;
  const handledToolsTokens = new Set<number>();
  const handledAgentsTokens = new Set<number>();

  const markOpaque = (reason: string) => {
    opaque = true;
    opaqueReason ??= reason;
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== "ident") continue;
    // Property names and method keys are not references to the code_mode
    // helper globals (`obj.fetch(...)`, `{ bash: true }`).
    if (isMemberAccess(tokens, i) || isObjectPropertyKey(tokens, i)) continue;
    const name = tok.value;
    if (OPAQUE_IDENTIFIERS.has(name)) {
      markOpaque(`dynamic construct: ${name}`);
      continue;
    }
    if (name === "tools") {
      const dot = tokens[i + 1];
      const method = tokens[i + 2];
      const open = tokens[i + 3];
      if (dot?.kind === "punct" && dot.value === "." && method?.kind === "ident" && open?.kind === "punct" && open.value === "(") {
        if (method.value === "search" || method.value === "describe") {
          handledToolsTokens.add(i);
          continue;
        }
        if (method.value === "call") {
          handledToolsTokens.add(i);
          const arg = callFirstStringArg(tokens, i + 3);
          if (!arg || arg.dynamic) {
            markOpaque("tools.call with a dynamic tool name");
            continue;
          }
          const toolName = arg.value;
          const cap = TOOL_CAPABILITIES[toolName] ?? "tools";
          capabilities.add(cap);
          if (cap === "network") {
            const host = findCallUrlHost(tokens, i + 3);
            if (host) hosts.add(host);
          }
          continue;
        }
      }
      if (!handledToolsTokens.has(i)) markOpaque("tools used outside search/describe/static call");
      continue;
    }
    if (name === "agents") {
      const dot = tokens[i + 1];
      const method = tokens[i + 2];
      const open = tokens[i + 3];
      if (
        dot?.kind === "punct" &&
        dot.value === "." &&
        method?.kind === "ident" &&
        (method.value === "start" || method.value === "ask" || method.value === "close") &&
        open?.kind === "punct" &&
        open.value === "("
      ) {
        capabilities.add("agents");
        handledAgentsTokens.add(i);
        continue;
      }
      if (!handledAgentsTokens.has(i)) markOpaque("agents used outside start/ask/close");
      continue;
    }
    const cap = HELPER_CAPABILITIES[name];
    if (!cap) continue;
    const open = tokens[i + 1];
    if (open?.kind !== "punct" || open.value !== "(") {
      markOpaque(`helper ${name} referenced without a direct call`);
      continue;
    }
    capabilities.add(cap);
    if (name === "fetch") {
      const arg = callFirstStringArg(tokens, i + 1);
      if (arg && !arg.dynamic) {
        const host = hostFromUrlLiteral(arg.value);
        if (host) hosts.add(host);
      }
    }
  }

  const ordered = CAPABILITY_ORDER.filter((cap) => capabilities.has(cap));
  const sortedHosts = [...hosts].sort();
  const key = ordered.length > 0 ? ordered.join("+") : "none";
  const summary =
    ordered.length === 0
      ? "none (pure computation)"
      : ordered
          .map((cap) => {
            if (cap === "network" && sortedHosts.length > 0) return `${CAPABILITY_LABELS[cap]} (${sortedHosts.join(" / ")})`;
            return CAPABILITY_LABELS[cap];
          })
          .join(", ");
  return {
    capabilities: ordered,
    hosts: sortedHosts,
    opaque,
    ...(opaqueReason ? { opaqueReason } : {}),
    key,
    summary,
  };
}

export function analyzeCodeModeInput(input: unknown): CodeModeScriptProfile {
  const code = input && typeof input === "object" ? (input as { code?: unknown }).code : undefined;
  if (typeof code !== "string") {
    return {
      capabilities: [],
      hosts: [],
      opaque: true,
      opaqueReason: "missing script source",
      key: "none",
      summary: "dynamic or obfuscated calls",
    };
  }
  return analyzeCodeModeScriptSource(code);
}

/** Scoped rule for an analyzable script profile; undefined for opaque scripts
 * whose effects cannot be pinned to a capability class. */
export function codeModeCapabilityRule(profile: CodeModeScriptProfile): string | undefined {
  if (profile.opaque) return undefined;
  return `code_mode(caps:${profile.key})`;
}

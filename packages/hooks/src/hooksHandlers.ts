// Hook handler execution + decision interpretation: five handler types
// (command, http, mcp_tool, prompt, agent) plus a JSON-decision parser turning
// stdout/exit codes into `{ action, reason, feedback, updatedInput }`. All
// handlers return a uniform `{ code, stdout, stderr, timedOut }`.

import { spawn } from "node:child_process";
import { type ResolvedSandbox, wrapCommand } from "@codepilot/sandbox/sandbox.js";
import { modelShellEnv } from "@codepilot/sandbox/wrap.js";
import { runInsideAgentHook } from "./hookRecursionGuard.js";
import type { HookEntry } from "./hooks.js";

const HOOK_TIMEOUT_MS = 10_000;

/** Uniform raw result from any handler type. */
export interface HookRawResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the hook was not run because its content isn't approved. */
  untrusted?: boolean | undefined;
}

/** Resolvers for the non-command/http handler types. Wired by the session
 * when MCP, provider, or sub-agent infrastructure is available. */
export interface HookResolvers {
  mcp?: ((tool: string, payload: Record<string, unknown>) => Promise<string>) | undefined;
  prompt?: ((prompt: string, payload: Record<string, unknown>) => Promise<string>) | undefined;
  agent?: ((objective: string, payload: Record<string, unknown>) => Promise<string>) | undefined;
}

// ---------------------------------------------------------------------------
// Command handler (default)
// ---------------------------------------------------------------------------

/** Spawn the hook command through the host shell. Hooks are NOT sandboxed by
 * default (user-authored config); an opt-in `sandbox` policy wraps with the
 * same OS sandbox as the `bash` tool (Seatbelt / bwrap). Payload on stdin as
 * JSON; stdout/stderr captured. */
export function runCommandHook(
  command: string,
  payload: Record<string, unknown>,
  cwd: string,
  timeout: number = HOOK_TIMEOUT_MS,
  sandbox?: ResolvedSandbox,
  envPassthrough?: string[],
): Promise<HookRawResult> {
  return new Promise((resolve) => {
    // Opt-in OS sandbox. A deny-fallback with no backend turns `command`
    // into an `exit 126` stub, which is the intended fail-closed behaviour.
    let effectiveCommand = command;
    let sandboxWarning: string | undefined;
    let wrappedShell: string | undefined;
    let wrappedShellArgs: string[] | undefined;
    if (sandbox && sandbox.mode !== "off") {
      const wrapped = wrapCommand(command, sandbox);
      effectiveCommand = wrapped.command;
      sandboxWarning = wrapped.warning;
      wrappedShell = wrapped.shell;
      wrappedShellArgs = wrapped.shellArgs;
    }
    // The wrap result owns the spawn shape when it carries one: the confined
    // shell is not the host shell — wsl-bwrap speaks through wsl.exe, win32-acl
    // through the jobobject helper — and feeding the wrapped command line to
    // the host shell either fails outright (a POSIX bwrap script reaching
    // cmd.exe) or, worse, executes the bare command with no confinement at all.
    const shell = wrappedShell ?? (process.platform === "win32" ? (process.env.COMSPEC ?? "cmd.exe") : "/bin/sh");
    const args = wrappedShell !== undefined ? (wrappedShellArgs ?? []) : process.platform === "win32" ? ["/d", "/s", "/c"] : ["-c"];
    const useCmdShell = wrappedShell === undefined && process.platform === "win32" && /(?:^|[\\/])cmd(?:\.exe)?$/i.test(shell);
    let child: import("node:child_process").ChildProcessWithoutNullStreams;
    try {
      const spawnOptions = {
        cwd,
        detached: process.platform !== "win32",
        // Hooks run user-authored shell with the session's full network reach;
        // handing them API keys by default makes a hook the cheapest secret
        // exfiltration path in the process. Same rule as the bash tool:
        // credential-shaped names are stripped unless the entry opts back in.
        env: modelShellEnv(process.env, {
          excludeSecrets: true,
          passthrough: envPassthrough,
        }),
        stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
      };
      child = useCmdShell ? spawn(effectiveCommand, { ...spawnOptions, shell }) : spawn(shell, [...args, effectiveCommand], spawnOptions);
    } catch (err) {
      resolve({
        code: 1,
        stdout: "",
        stderr: (err as Error).message,
        timedOut: false,
      });
      return;
    }
    if (sandboxWarning) process.stderr.write(`${sandboxWarning}\n`);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform !== "win32" && child.pid) {
          process.kill(-child.pid, "SIGTERM");
          const group = child.pid;
          setTimeout(() => {
            try {
              process.kill(-group, "SIGKILL");
            } catch {
              /* already gone */
            }
          }, 200).unref();
        } else if (child.pid) {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
          }).unref();
        } else child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    }, timeout);
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout: "", stderr: e.message, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf-8").slice(0, 10_000),
        stderr: Buffer.concat(err).toString("utf-8").slice(0, 10_000),
        timedOut,
      });
    });
    // Hooks that exit before reading stdin (deny stubs, instant scripts)
    // close the pipe — treat EPIPE as benign, not an unhandled exception
    // (Vitest fails the suite on uncaught EPIPE on Linux CI).
    child.stdin.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "EPIPE" || e.code === "ERR_STREAM_DESTROYED") return;
      // Surface unexpected stdin errors via stderr capture.
      err.push(Buffer.from(e.message));
    });
    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (e) {
      const errObj = e as NodeJS.ErrnoException;
      if (errObj.code !== "EPIPE" && errObj.code !== "ERR_STREAM_DESTROYED") {
        err.push(Buffer.from(errObj.message ?? String(e)));
      }
    }
  });
}

// ---------------------------------------------------------------------------
// HTTP handler
// ---------------------------------------------------------------------------

/** POST the hook payload to an HTTP endpoint and interpret the response. */
export async function runHttpHook(
  url: string,
  payload: Record<string, unknown>,
  headers: Record<string, string> | undefined,
  timeout: number = HOOK_TIMEOUT_MS,
): Promise<HookRawResult> {
  const body = JSON.stringify(payload);
  try {
    const { request } = await import("node:https");
    const { request: httpRequest } = await import("node:http");
    const u = new URL(url);
    const isHttps = u.protocol === "https:";
    const reqFn = isHttps ? request : httpRequest;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = reqFn(
        {
          method: "POST",
          hostname: u.hostname,
          port: u.port || (isHttps ? 443 : 80),
          path: u.pathname + u.search,
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            "Content-Length": String(Buffer.byteLength(body)),
            ...(headers ?? {}),
          },
          signal: ac.signal,
        },
        (r) => {
          const chunks: Buffer[] = [];
          r.on("data", (c: Buffer) => chunks.push(c));
          r.on("end", () => {
            resolve({
              status: r.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf-8"),
            });
          });
        },
      );
      req.on("error", reject);
      req.write(body);
      req.end();
    });
    clearTimeout(timer);
    // 4xx → treat as block (exit 2); 5xx → warning (exit 1); 2xx → OK.
    if (res.status >= 400 && res.status < 500) {
      return { code: 2, stdout: res.body, stderr: res.body, timedOut: false };
    }
    if (res.status >= 500) {
      return {
        code: 1,
        stdout: "",
        stderr: `hook http ${res.status}: ${res.body.slice(0, 200)}`,
        timedOut: false,
      };
    }
    return { code: 0, stdout: res.body, stderr: "", timedOut: false };
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    // AbortError → timed out
    if (msg.includes("aborted") || msg.includes("AbortError")) {
      return {
        code: 1,
        stdout: "",
        stderr: "hook http timed out",
        timedOut: true,
      };
    }
    return { code: 1, stdout: "", stderr: msg, timedOut: false };
  }
}

// ---------------------------------------------------------------------------
// MCP / prompt / agent handlers
// ---------------------------------------------------------------------------

/** MCP tool handler: invoke `<server>:<tool>` with the payload as args.
 * The tool's text result is interpreted as the decision JSON. */
export async function runMcpToolHook(tool: string, payload: Record<string, unknown>, resolver: HookResolvers["mcp"]): Promise<HookRawResult> {
  if (!resolver) {
    return {
      code: 1,
      stdout: "",
      stderr: "mcp_tool hook: no MCP resolver configured",
      timedOut: false,
    };
  }
  try {
    const result = await resolver(tool, payload);
    return { code: 0, stdout: result, stderr: "", timedOut: false };
  } catch (err) {
    return {
      code: 1,
      stdout: "",
      stderr: (err as Error).message,
      timedOut: false,
    };
  }
}

/** Prompt handler: send the payload to the small model and interpret
 * the response text as the decision JSON. */
export async function runPromptHook(prompt: string, payload: Record<string, unknown>, resolver: HookResolvers["prompt"]): Promise<HookRawResult> {
  if (!resolver) {
    return {
      code: 1,
      stdout: "",
      stderr: "prompt hook: no prompt resolver configured",
      timedOut: false,
    };
  }
  try {
    const result = await resolver(prompt, payload);
    return { code: 0, stdout: result, stderr: "", timedOut: false };
  } catch (err) {
    return {
      code: 1,
      stdout: "",
      stderr: (err as Error).message,
      timedOut: false,
    };
  }
}

/** Agent handler: spawn a sub-agent with the payload as objective. */
export async function runAgentHook(objective: string, payload: Record<string, unknown>, resolver: HookResolvers["agent"]): Promise<HookRawResult> {
  if (!resolver) {
    return {
      code: 1,
      stdout: "",
      stderr: "agent hook: no agent resolver configured",
      timedOut: false,
    };
  }
  try {
    // Everything the resolver awaits — the whole hook-spawned sub-agent run —
    // inherits the recursion-guard context; see hookRecursionGuard.ts.
    const result = await runInsideAgentHook(() => resolver(objective, payload));
    return { code: 0, stdout: result, stderr: "", timedOut: false };
  } catch (err) {
    return {
      code: 1,
      stdout: "",
      stderr: (err as Error).message,
      timedOut: false,
    };
  }
}

// ---------------------------------------------------------------------------
// Dispatch: pick the right handler for a hook entry
// ---------------------------------------------------------------------------

/** Execute a single hook entry, dispatching to the right handler type.
 * Returns the uniform raw result. Every handler type is gated by `isTrusted`
 * before it can run. */
export async function dispatchHook(
  hook: HookEntry,
  payload: Record<string, unknown>,
  cwd: string,
  resolvers: HookResolvers,
  isTrusted: (hook: HookEntry) => boolean,
  hashPrefix: (subject: string) => string,
  sandbox?: ResolvedSandbox,
): Promise<HookRawResult> {
  if (!isTrusted(hook)) {
    const subject = hook.command ?? hook.http ?? hook.mcpTool ?? hook.prompt ?? hook.agent ?? "";
    const kind = hook.command ? "command" : hook.http ? "http" : hook.mcpTool ? "mcp_tool" : hook.prompt ? "prompt" : "agent";
    return {
      code: 0,
      stdout: "",
      stderr: `hook ${kind} not trusted (hash ${hashPrefix(subject)} not approved). Approve via /hooks or .codepilot/hook_trust.json.`,
      timedOut: false,
      untrusted: true,
    };
  }
  // HTTP handler: POST the payload to the configured URL and interpret
  // the response body as the decision JSON.
  if (hook.http) {
    return runHttpHook(hook.http, payload, hook.httpHeaders, hook.timeout);
  }
  // MCP tool handler: invoke an MCP server tool.
  if (hook.mcpTool) {
    return runMcpToolHook(hook.mcpTool, payload, resolvers.mcp);
  }
  // Prompt handler: send the payload to the small model.
  if (hook.prompt) {
    return runPromptHook(hook.prompt, payload, resolvers.prompt);
  }
  // Agent handler: spawn a sub-agent.
  if (hook.agent) {
    return runAgentHook(hook.agent, payload, resolvers.agent);
  }
  // Command handler (default).
  const command = hook.command;
  if (!command) {
    return {
      code: 1,
      stdout: "",
      stderr: "hook has no handler (command, http, mcp_tool, prompt, or agent)",
      timedOut: false,
    };
  }
  return runCommandHook(command, payload, cwd, hook.timeout, sandbox, hook.envPassthrough);
}

// ---------------------------------------------------------------------------
// Decision interpretation
// ---------------------------------------------------------------------------

export interface HookDecision {
  action: "allow" | "block";
  reason?: string | undefined;
  feedback?: string | undefined;
  rewrittenPrompt?: string | undefined;
  /** PreToolUse: replacement input object. */
  updatedInput?: unknown | undefined;
  /** PostToolUse: replacement tool-result TEXT the model sees. Lets a hook
   * redact/sanitize/summarize output before it reaches the model (unlike
   * `feedback`, which only appends). Honoured only for PostToolUse; the first
   * hook that returns one wins and later hooks see the rewritten text. */
  updatedResult?: string | undefined;
  /** PreCompact: extra compact instructions the hook asks the summary to
   * preserve (stdout JSON `additionalInstructions` / `additional_instructions`). */
  additionalInstructions?: string | undefined;
}

/**
 * Parse a hook's stdout (and exit code) into a structured decision.
 * Exit 2 always wins as "block". Otherwise we look for a JSON object on
 * stdout; if present, its fields override the exit-code interpretation.
 */
export function interpretDecision(r: HookRawResult): HookDecision {
  if (r.code === 2) {
    return { action: "block", reason: r.stderr.trim() || undefined };
  }
  // Try to parse stdout as JSON. Be tolerant: ignore leading/trailing
  // whitespace and non-JSON lines (common when a hook prints a log line
  // before the JSON).
  const json = extractJson(r.stdout);
  if (json) {
    const action = json.decision === "block" ? "block" : "allow";
    const reason = typeof json.reason === "string" ? json.reason : undefined;
    const feedback = typeof json.feedback === "string" ? json.feedback : undefined;
    const rewrittenPrompt = typeof json.prompt === "string" ? json.prompt : undefined;
    const updatedInput = "updatedInput" in json ? json.updatedInput : undefined;
    const updatedResult = typeof json.updatedResult === "string" ? json.updatedResult : undefined;
    const additionalInstructions =
      typeof json.additionalInstructions === "string"
        ? json.additionalInstructions
        : typeof json.additional_instructions === "string"
          ? json.additional_instructions
          : undefined;
    return {
      action,
      reason,
      feedback,
      rewrittenPrompt,
      updatedInput,
      updatedResult,
      additionalInstructions,
    };
  }
  return { action: "allow" };
}

/** Extract the first JSON object from a string. Returns null if none. */
export function extractJson(s: string): Record<string, unknown> | null {
  const start = s.indexOf("{");
  if (start < 0) return null;
  // Find the matching closing brace (naive — hooks are short).
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        const candidate = s.slice(start, i + 1);
        try {
          return JSON.parse(candidate) as Record<string, unknown>;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/**
 * Match a discriminator value against a matcher. For SessionStart etc.,
 * the matcher may be "*" (all), a bare value ("startup"), or a regex
 * ("/^compact/"). This implements matcher semantics.
 */
export function matchDiscriminator(matcher: string, value: string): boolean {
  if (matcher === "*" || matcher === "") return true;
  // Regex form: /pattern/
  if (matcher.startsWith("/") && matcher.endsWith("/") && matcher.length > 1) {
    try {
      return new RegExp(matcher.slice(1, -1)).test(value);
    } catch {
      return false;
    }
  }
  // Bare value: exact match (case-insensitive, since these are enums).
  return matcher.toLowerCase() === value.toLowerCase();
}

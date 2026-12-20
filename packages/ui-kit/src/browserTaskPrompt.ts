// `/browser <task>` expansion: the user explicitly invokes browser control in
// natural language, and the agent — not the user — drives the browser. The
// expansion pins the turn to the controlled-browser tools so the agent really
// operates pages instead of substituting websearch or prior knowledge.

export function browserTaskPrompt(task: string): string {
  return [
    "The user explicitly invoked browser control. Complete the task below by driving the controlled browser yourself with the browser tools: open pages, read the snapshot, decide each next step, click / fill / navigate as needed — keep operating autonomously until the task is genuinely complete, then report the outcome concisely with the key facts (names, prices, links — whatever the task asked for). Do not substitute websearch or prior knowledge for actually operating the browser when the task involves a live site. If no browser tools are available in this session, say so once and stop.",
    "",
    `Task: ${task}`,
  ].join("\n");
}

const BROWSER_DIRECT_VERBS = new Set([
  "open",
  "navigate",
  "go",
  "snapshot",
  "snap",
  "screenshot",
  "shot",
  "click",
  "fill",
  "press",
  "scroll",
  "eval",
  "evaluate",
  "import",
  "console",
  "network",
  "net",
  "downloads",
  "dl",
  "tabs",
  "use",
  "close",
  "wait",
]);

/** True when `/browser <text>` is a direct user-driven verb line rather than
 * a natural-language task for the agent. */
export function isBrowserDirectLine(text: string): boolean {
  const verb = text.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  return BROWSER_DIRECT_VERBS.has(verb);
}

export const BROWSER_TASK_USAGE =
  "Usage: /browser <task|verb> — natural language lets the agent drive; verbs such as open, snapshot, click, fill, tabs execute directly";

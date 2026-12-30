/**
 * Tool label metadata shared by every client (web step list, TUI transcript,
 * CLI renderer). One table so what a tool call "reads as" is changed once.
 */

export type ToolCategory = "read" | "list" | "search" | "edit" | "write" | "bash" | "web" | "task" | "memory" | "plan" | "ask" | "other";

const CATEGORY_BY_NAME: Record<string, ToolCategory> = {
  read_file: "read",
  read: "read",
  read_artifact: "read",
  view: "read",
  list_dir: "list",
  ls: "list",
  glob: "search",
  grep: "search",
  search: "search",
  code_search: "search",
  semantic_search: "search",
  edit_file: "edit",
  edit: "edit",
  multi_edit: "edit",
  apply_patch: "edit",
  str_replace: "edit",
  write_file: "write",
  write: "write",
  create_file: "write",
  bash: "bash",
  bash_output: "bash",
  bash_kill: "bash",
  write_stdin: "bash",
  read_image: "read",
  notebook_edit: "edit",
  skill: "task",
  shell: "bash",
  run_command: "bash",
  web_fetch: "web",
  fetch: "web",
  web_search: "web",
  task: "task",
  task_batch: "task",
  task_team: "task",
  spawn_agent: "task",
  team: "task",
  memory_write: "memory",
  remember: "memory",
  memory: "memory",
  plan: "plan",
  todo_write: "plan",
  update_plan: "plan",
  ask_user_question: "ask",
  goal: "task",
};

export function toolCategory(name: string): ToolCategory {
  const direct = CATEGORY_BY_NAME[name];
  if (direct) return direct;
  const n = name.toLowerCase();
  if (n.includes("read")) return "read";
  if (n.includes("search") || n.includes("grep") || n.includes("find")) return "search";
  if (n.includes("edit") || n.includes("patch") || n.includes("replace")) return "edit";
  if (n.includes("write") || n.includes("create")) return "write";
  if (n.includes("bash") || n.includes("shell") || n.includes("exec")) return "bash";
  if (n.includes("web") || n.includes("fetch") || n.includes("http")) return "web";
  if (n.includes("memory")) return "memory";
  if (n.includes("agent") || n.includes("task")) return "task";
  return "other";
}

/** Past-tense verb for a step header; the UI translates it. */
export const CATEGORY_VERB: Record<ToolCategory, string> = {
  read: "Read",
  list: "Listed",
  search: "Searched",
  edit: "Edited",
  write: "Wrote",
  bash: "Ran command",
  web: "Fetched",
  task: "Delegated",
  memory: "Saved memory",
  plan: "Updated plan",
  ask: "Asked you",
  other: "Called",
};

/** Present-tense verbs for the activity line while a step runs. */
export const CATEGORY_ACTIVE: Record<ToolCategory, string> = {
  read: "Reading",
  list: "Listing",
  search: "Searching",
  edit: "Editing",
  write: "Writing",
  bash: "Running",
  web: "Fetching",
  task: "Delegating",
  memory: "Saving memory",
  plan: "Planning",
  ask: "Waiting for you",
  other: "Calling",
};

export type PatchTouch = { op: "add" | "update" | "delete"; path: string };

/** File ops declared in an apply_patch body (headers only — no full parse). */
export function patchTouches(patch: string): PatchTouch[] {
  const out: PatchTouch[] = [];
  for (const line of patch.split(/\r?\n/)) {
    for (const [prefix, op] of [
      ["*** Add File: ", "add"],
      ["*** Update File: ", "update"],
      ["*** Delete File: ", "delete"],
    ] as const) {
      if (line.startsWith(prefix)) {
        const path = line.slice(prefix.length).trim();
        if (path) out.push({ op, path });
        break;
      }
    }
  }
  return out;
}

/** Paths a tool call touches (single-file fields or apply_patch headers). */
export function toolFilePaths(input: unknown): string[] {
  if (input === undefined || input === null || typeof input !== "object") return [];
  const o = input as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath", "notebook_path"]) {
    const v = o[key];
    if (typeof v === "string" && v.trim() !== "") return [v.trim()];
  }
  if (typeof o.patch === "string") return patchTouches(o.patch).map((t) => t.path);
  return [];
}

/**
 * Done/active verbs for tools that carry the `task` category without
 * delegating: goal loops, the shared board, skill loading, the task boundary,
 * and background controls. Their `action` says what happened.
 */
export function taskFamilyVerb(name: string, input: unknown): { done: string; active: string } | undefined {
  const action = input && typeof input === "object" ? (input as Record<string, unknown>).action : undefined;
  const a = typeof action === "string" ? action : undefined;
  if (name === "task") {
    if (a === "wait") return { done: "Waited for subtask", active: "Waiting for subtask" };
    if (a === "interrupt") return { done: "Interrupted subtask", active: "Interrupting subtask" };
    if (a === "list") return { done: "Listed subtasks", active: "Listing subtasks" };
    return undefined;
  }
  if (name === "task_batch") return { done: "Ran subagent batch", active: "Running subagent batch" };
  if (name === "task_team") return { done: "Orchestrated team", active: "Orchestrating team" };
  if (name === "goal") {
    return a === "status" ? { done: "Goal status", active: "Reporting goal status" } : { done: "Started goal", active: "Starting goal" };
  }
  if (name === "task_board") {
    switch (a) {
      case "list":
        return { done: "Listed board tasks", active: "Listing board tasks" };
      case "get":
        return { done: "Read board task", active: "Reading board task" };
      case "create":
        return { done: "Created board task", active: "Creating board task" };
      case "claim":
        return { done: "Claimed board task", active: "Claiming board task" };
      case "complete":
        return {
          done: "Completed board task",
          active: "Completing board task",
        };
      case "update":
        return { done: "Updated board task", active: "Updating board task" };
      case "release":
        return { done: "Released board task", active: "Releasing board task" };
      case "reopen":
        return { done: "Reopened board task", active: "Reopening board task" };
      case "delete":
        return { done: "Deleted board task", active: "Deleting board task" };
      default:
        return undefined;
    }
  }
  if (name === "skill") return { done: "Loaded skill", active: "Loading skill" };
  if (name === "start_new_task") return { done: "Started new task", active: "Starting new task" };
  return undefined;
}

/**
 * Action verb for a tool step. Prefer what happened (Wrote / Edited / Read…)
 * over the tool's internal name — apply_patch Add-only reads as Wrote.
 */
export function toolVerb(name: string, input?: unknown): string {
  const cat = toolCategory(name);
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    const patch = o.patch;
    if (typeof patch === "string") {
      const touches = patchTouches(patch);
      if (touches.length > 0 && touches.every((t) => t.op === "add")) return CATEGORY_VERB.write;
      if (touches.length > 0 && touches.every((t) => t.op === "delete")) return "Deleted";
    }
    if (cat === "task") {
      const own = taskFamilyVerb(name, input);
      if (own) return own.done;
    }
    if (name === "plan" && o.action === "done") return "Plan ready";
  }
  if (cat === "other") return name;
  return CATEGORY_VERB[cat];
}

/** Present-tense form of {@link toolVerb} for the live activity line. */
export function toolActiveVerb(name: string, input?: unknown): string {
  const cat = toolCategory(name);
  if (cat === "task") {
    const own = taskFamilyVerb(name, input);
    if (own) return own.active;
  }
  if (cat === "other") return `Calling ${name}`;
  return CATEGORY_ACTIVE[cat];
}

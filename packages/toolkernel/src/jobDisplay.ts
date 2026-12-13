// Job-tool display vocabulary: which tools carry a job_id that the UI
// enriches with the original command. Leaf module — pure constant.

export const JOB_DISPLAY_TOOLS: ReadonlySet<string> = new Set([
  "bash_output",
  "bash_kill",
  "write_stdin",
]);

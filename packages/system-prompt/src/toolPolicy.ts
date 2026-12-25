/** Tool-Use Policy bullets — gated by the tools exposed this session.
 *
 * Cross-tool judgement only: how a single tool works belongs in that tool's
 * description, and failure handling lives in `# Doing tasks`. */

interface PolicyBullet {
  requires?: string[];
  text: string;
}

export function toolUsePolicy(toolNames: string[]): string {
  const have = new Set(toolNames);
  const canMutate = ["apply_patch", "edit_file", "write_file"].some((n) => have.has(n));

  const bullets: PolicyBullet[] = [
    {
      text: canMutate
        ? `- **Research before you mutate.** Read the failing paths, edit against what is on disk, then re-run the check. Batch related edits; do not alternate tiny edit → verify → tiny edit. If a write was wrong, fix it with the same mutator on that path.`
        : `- **Research before you mutate.** Gather evidence with the read tools before answering or proposing a change.`,
    },
    {
      requires: ["task"],
      text: `- **Delegate with \`task\`** for broad multi-hop search or parallel independent work, never for a single read or one-file fix. If the user asks for a subagent, use one. One ask → **one** objective unless fan-out was requested.`,
    },
    {
      requires: ["task"],
      text: `- **Use \`task\` conclusions** without repeating the search; verify the key claims only before a high-risk change, an absence/security claim, or publishing them. Prefer \`continue_session_id\` over re-dispatch; on **Blocker** honour \`need\`, then resume.`,
    },
    {
      requires: ["ask_user_question"],
      text: `- **Ask vs explore.** Facts in the repo → look them up. Preference, authorization or acceptance criteria → \`ask_user_question\`.`,
    },
    {
      text: `- **Keep output small.** It is re-sent every later turn: read a window, not a whole log or fixture${
        have.has("read_artifact")
          ? "; leave large output as an artifact and pull slices with `read_artifact`"
          : ""
      }.`,
    },
    {
      requires: ["read_file"],
      text: `- **Content no longer visible is unread.** ${
        have.has("read_artifact")
          ? "`art_<hash>` → `read_artifact`; otherwise `read_file` again."
          : "`read_file` it again."
      } Never reconstruct it from memory.`,
    },
    {
      requires: ["apply_patch"],
      text: `- **One mutator per path.** Do not mix \`apply_patch\` with another edit tool on the same file.`,
    },
  ];

  return (
    "\n" +
    bullets
      .filter((b) => !b.requires || b.requires.every((t) => have.has(t)))
      .map((b) => b.text)
      .join("\n")
  );
}

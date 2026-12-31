/** Tool-Use Policy bullets — gated by the tools exposed this session.
 *
 * Cross-tool judgement only: how a single tool works belongs in that tool's
 * description, and failure handling lives in `# Doing tasks`. */

interface PolicyBullet {
  requires?: string[] | undefined;
  text: string;
}

export function toolUsePolicy(toolNames: string[]): string {
  const have = new Set(toolNames);
  const canMutate = ["apply_patch", "edit_file", "write_file"].some((n) => have.has(n));

  const bullets: PolicyBullet[] = [
    {
      text: canMutate
        ? `- **Make changes and verify them.** Read relevant inputs, make the change, then check it. Batch related changes instead of tiny edit → verify cycles. If wrong, fix with the same tool on that target.`
        : `- **Answer from evidence.** Use tools for what you need; answer once the evidence supports it.`,
    },
    {
      requires: ["task"],
      text: `- **Delegate with \`task\`** for broad multi-hop search or parallel work, not a single read or one-file fix; use it to keep noisy logs out of this context. If the user asks for a subagent, use one. One ask → **one** objective unless fan-out was requested.`,
    },
    {
      requires: ["task"],
      text: `- **Use \`task\` conclusions** without redoing the search; verify the key claims only before a high-risk change, an absence/security claim, or publishing. Prefer \`continue_session_id\` over re-dispatch; on **Blocker** honour \`need\`, then resume.`,
    },
    {
      requires: ["ask_user_question"],
      text: `- **Ask only when needed.** Check facts with tools; use \`ask_user_question\` only for preferences, authorization, or acceptance criteria that change the deliverable or are hard to reverse; otherwise assume reasonably and continue. Batch related questions (≤4).`,
    },
    {
      text: `- **Keep output small.** Results are re-sent every turn: read a window, not a whole log${
        have.has("bash")
          ? "; run noisy commands with quiet flags or filter to key results, errors, and the last few dozen lines (keep the true exit status)"
          : ""
      }${have.has("read_artifact") ? "; leave large output as an artifact and pull slices with `read_artifact`" : ""}.`,
    },
    {
      requires: ["read_file"],
      text: `- **Content no longer visible is unread.** ${
        have.has("read_artifact") ? "`art_<hash>` → `read_artifact`; otherwise `read_file` again." : "`read_file` it again."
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

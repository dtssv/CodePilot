// Team prompt constructors: leader decompose/summary and member voting
// prompts with their structured-output schemas.

import type { TeamConflict, TeamMemberResult } from "./teamSpec.js";

/** JSON schema for the leader's decomposition pass. */
export function assignmentSchema(names: string[]): Record<string, unknown> {
  return {
    type: "object",
    required: ["assignments"],
    properties: {
      assignments: {
        type: "array",
        description: `One entry per member that needs an assignment: ${names.join(", ")}`,
        items: {
          type: "object",
          required: ["member", "objective"],
          properties: {
            member: { type: "string", enum: names },
            objective: {
              type: "string",
              description:
                "A self-contained objective: the goal, the files/areas to work in, and exactly what to report back.",
            },
          },
        },
      },
    },
  };
}

export function decomposePrompt(objective: string, roster: string): string {
  return (
    `You are the LEADER of an agent team working on this goal:\n\n${objective}\n\n` +
    `Your team:\n${roster}\n\n` +
    `Split the goal into one assignment per member listed as NEEDS-ASSIGNMENT. ` +
    `Investigate the codebase first (you are read-only) so the assignments name real ` +
    `files and real work. Rules:\n` +
    `- Assignments must be independently executable — members run in PARALLEL and ` +
    `cannot talk to each other.\n` +
    `- Do NOT give two members overlapping edits to the same file.\n` +
    `- Respect each member's stated remit (a specialist keeps its specialty).\n` +
    `- Each assignment states the goal, where to work, and what to report back.`
  );
}

export function summaryPrompt(
  objective: string,
  members: TeamMemberResult[],
  conflicts: TeamConflict[],
): string {
  const body = members
    .map(
      (m) =>
        `<member name="${m.name}" role="${m.role}" ok="${m.ok}" steps="${m.steps}">\n` +
        `<objective>${m.objective}</objective>\n` +
        `<files_written>${m.filesTouched.join(", ") || "none"}</files_written>\n` +
        `<conclusion>\n${m.conclusion}\n</conclusion>\n</member>`,
    )
    .join("\n\n");
  const conflictBlock =
    conflicts.length > 0
      ? `\n\nFILE CONFLICTS — these files were written by more than one member, so ` +
        `their changes may have clobbered each other. Call this out explicitly and ` +
        `say what the user should verify:\n` +
        conflicts.map((c) => `- ${c.file}: ${c.members.join(", ")}`).join("\n")
      : "";

  return (
    `You are the LEADER of an agent team. The team's goal was:\n\n${objective}\n\n` +
    `Every member has finished. Write the team's single report for the parent agent.\n\n` +
    `${body}${conflictBlock}\n\n` +
    `Your report must: state what the team accomplished against the goal; list what ` +
    `each member changed; flag contradictions between members, unfinished work, and ` +
    `any file conflicts above; and end with what remains to be done ("none" if ` +
    `nothing). Do not re-do the members' work or re-read their files — synthesise ` +
    `what they reported. Be terse and concrete.`
  );
}

export function votePrompt(objective: string, members: TeamMemberResult[]): string {
  const body = members
    .map(
      (m) =>
        `<candidate member="${m.name}" role="${m.role}">\n${m.conclusion}\n</candidate>`,
    )
    .join("\n\n");
  return (
    `Several agents independently worked on the same goal:\n\n${objective}\n\n` +
    `${body}\n\n` +
    `Decide which single answer the team should stand behind. Judge by agreement ` +
    `(what most members independently concluded), evidence quality, and internal ` +
    `consistency — not by length or confidence of tone. Return JSON: the winning ` +
    `member, a one-line rationale, and which members agreed with the winner.`
  );
}

export const VOTE_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["winner", "rationale"],
  properties: {
    winner: { type: "string", description: "The name of the winning member." },
    rationale: { type: "string", description: "One line: why this answer won." },
    agreed_with_winner: {
      type: "array",
      items: { type: "string" },
      description: "Names of members whose conclusions agree with the winner.",
    },
  },
};

/**
 * Triage decision schema: after the parallel join the leader reviews failed
 * members and picks the assignments worth one recovery round. Respawning is
 * expensive — the schema forces a per-member note so the decision is auditable.
 */
export const TRIAGE_SCHEMA: Record<string, unknown> = {
  type: "object",
  required: ["decisions"],
  properties: {
    decisions: {
      type: "array",
      items: {
        type: "object",
        required: ["member", "respawn"],
        properties: {
          member: { type: "string", description: "Failed member name." },
          respawn: { type: "boolean", description: "true to re-run this assignment once with a fresh member." },
          note: { type: "string", description: "One line: why respawn or why accept the loss." },
        },
      },
    },
  },
};

export function triagePrompt(
  objective: string,
  failed: Array<{ name: string; objective: string; conclusion: string }>,
): string {
  const rows = failed
    .map(
      (f) =>
        `- ${f.name}\n  assignment: ${f.objective}\n  failure output: ${f.conclusion.slice(0, 600)}`,
    )
    .join("\n");
  return (
    `You are the leader of an agent team. The team's objective:\n${objective}\n\n` +
    `These members FAILED their assignments:\n${rows}\n\n` +
    `For each failed member decide whether the assignment deserves ONE recovery attempt ` +
    `by a fresh member. Respawn when the failure looks transient (timeout, tooling flake, ` +
    `interrupted infrastructure) or the member reported partial progress a fresh attempt can ` +
    `build on. Accept the loss when the failure is fundamental (impossible assignment, ` +
    `missing capability, repeated logical dead-end) or the work is not critical to the objective. ` +
    `Reply with JSON only.`
  );
}


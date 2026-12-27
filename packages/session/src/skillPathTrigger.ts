import { relative } from "node:path";
import { toPosixPath } from "@codepilot/platform/posixPath.js";
import { skillsMatchingPath } from "@codepilot/skills/skills.js";
import type { Skill } from "@codepilot/skills/skills.js";

const injectedBySession = new Map<string, Set<string>>();
const bodiesBySession = new Map<string, string>();

const SKILL_BODY_BUDGET = 32 * 1024;

type SkillHost = {
  id: string;
  cwd: string;
  discoveredSkills: readonly Skill[];
};

export function consumePathTriggeredSkills(host: SkillHost, absPath: string): string {
  const rel = toPosixPath(relative(host.cwd, absPath));
  if (rel.length === 0 || rel.startsWith("../") || rel === "..") return "";
  const matches = skillsMatchingPath(host.discoveredSkills, rel);
  if (matches.length === 0) return "";
  let seen = injectedBySession.get(host.id);
  if (!seen) {
    seen = new Set();
    injectedBySession.set(host.id, seen);
  }
  const fresh = matches.filter((s) => !seen.has(s.name));
  if (fresh.length === 0) return "";
  const parts: string[] = [];
  let bytes = 0;
  for (const skill of fresh) {
    seen.add(skill.name);
    if (bytes + skill.body.length > SKILL_BODY_BUDGET) {
      parts.push(`(further path-triggered skills capped at ${SKILL_BODY_BUDGET} bytes — load ${skill.name} with the skill tool)`);
      break;
    }
    parts.push(`# skill: ${skill.name}\n${skill.body}`);
    bytes += skill.body.length;
  }
  const body = parts.join("\n\n---\n\n");
  const prior = bodiesBySession.get(host.id);
  bodiesBySession.set(host.id, prior ? `${prior}\n\n${body}` : body);
  return `\n\nSYSTEM NOTICE — path-triggered skills match this file and were not yet loaded this session:\n${body}`;
}

export function pathTriggeredSkillsNote(sessionId: string): string {
  return bodiesBySession.get(sessionId) ?? "";
}

export function clearPathTriggeredSkills(sessionId: string): void {
  injectedBySession.delete(sessionId);
  bodiesBySession.delete(sessionId);
}

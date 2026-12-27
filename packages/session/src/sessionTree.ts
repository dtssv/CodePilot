// Fork lineage view: sessions are separate JSONL files linked by the
// `forkedFrom` header, so a tree is reconstructed by joining children to
// their parent reference.

import type { ForkOrigin } from "@codepilot/contracts/session.js";
import { readSessionTextSync } from "@codepilot/session-store/forkChain.js";
import { parseSessionForkOrigin } from "@codepilot/session-store/format.js";
import { listSessions } from "./sessionFactory.js";
import { getSessionsDir } from "@codepilot/session-store/paths.js";

interface SessionTreeEntry {
  id: string;
  title: string;
  current: boolean;
  children: SessionTreeEntry[];
}

function readForkOrigin(dir: string, id: string): ForkOrigin | undefined {
  const header = readSessionTextSync(dir, id)
    .split("\n")
    .find((l) => l.trim().length > 0);
  if (!header) return undefined;
  try {
    return parseSessionForkOrigin(JSON.parse(header));
  } catch {
    return undefined;
  }
}

/** Build the fork tree containing `currentId`. Returns the root entries (a
 * single root for a well-formed chain; orphaned roots when the parent file is
 * gone). Titles are best-effort from the session index. */
export async function getSessionTree(currentId: string): Promise<SessionTreeEntry[]> {
  const dir = getSessionsDir();
  const summaries = await listSessions().catch(() => []);
  const titles = new Map(summaries.map((s) => [s.id, s.title]));
  const ids = new Set(summaries.map((s) => s.id));
  ids.add(currentId);

  const parentOf = new Map<string, string | undefined>();
  for (const id of ids) parentOf.set(id, readForkOrigin(dir, id)?.sessionId);

  const rootOf = (id: string): string => {
    const seen = new Set<string>();
    let cur = id;
    while (!seen.has(cur) && seen.size <= 32) {
      seen.add(cur);
      const parent = parentOf.get(cur);
      if (!parent || !ids.has(parent)) break;
      cur = parent;
    }
    return cur;
  };

  const children = new Map<string, string[]>();
  for (const [id, parent] of parentOf) {
    if (!parent) continue;
    const list = children.get(parent) ?? [];
    list.push(id);
    children.set(parent, list);
  }

  const build = (id: string, seen: Set<string>): SessionTreeEntry => {
    if (seen.has(id)) {
      return {
        id,
        title: titles.get(id) ?? "(untitled)",
        current: id === currentId,
        children: [],
      };
    }
    seen.add(id);
    return {
      id,
      title: titles.get(id) ?? "(untitled)",
      current: id === currentId,
      children: (children.get(id) ?? []).sort().map((childId) => build(childId, seen)),
    };
  };

  const root = rootOf(currentId);
  return [build(root, new Set())];
}

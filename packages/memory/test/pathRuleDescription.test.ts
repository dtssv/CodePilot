// Pull-on-demand rule tier: a pathless rule carrying frontmatter
// `description` must NOT be injected always-on — its body stays out of the
// resident prompt; a compact index entry (file + description + exact pull
// path) is what the prompt carries instead, and the model pulls the body
// through the ordinary read channel when a task matches the description.

import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadPathRules,
  partitionPathRules,
  renderPathRules,
  renderPullableRulesIndex,
} from "../src/pathRules.js";

function workspaceWith(rules: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "pathrules-desc-"));
  const dir = join(root, ".codepilot", "rules");
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(rules)) {
    writeFileSync(join(dir, name), text);
  }
  return root;
}

describe("description-only pull tier", () => {
  it("parses frontmatter description onto the rule", () => {
    const cwd = workspaceWith({
      "api-style.md": "---\ndescription: API design conventions for this repo\n---\nUse nouns not verbs in endpoints.\n",
    });
    const [rule] = loadPathRules(cwd);
    expect(rule?.description).toBe("API design conventions for this repo");
    expect(rule?.body).toBe("Use nouns not verbs in endpoints.");
  });

  it("partitions a pathless description rule into pullable, never active", () => {
    const cwd = workspaceWith({
      "api-style.md": "---\ndescription: API design conventions\n---\nUse nouns.\n",
      "always.md": "No frontmatter at all — always-on body.\n",
    });
    const rules = loadPathRules(cwd);
    const { active, dormant, pullable } = partitionPathRules(rules, new Set());
    expect(active.map((r) => r.file)).toEqual(["always.md"]);
    expect(dormant).toEqual([]);
    expect(pullable.map((r) => r.file)).toEqual(["api-style.md"]);
    // The pullable body must not leak into the active render either.
    expect(renderPathRules(active)).not.toContain("Use nouns.");
  });

  it("renders the pull index with exact paths and descriptions", () => {
    const cwd = workspaceWith({
      "api-style.md": "---\ndescription: API design conventions\n---\nUse nouns.\n",
    });
    const { pullable } = partitionPathRules(loadPathRules(cwd), new Set());
    const index = renderPullableRulesIndex(pullable);
    expect(index).toContain("api-style");
    expect(index).toContain("API design conventions");
    expect(index).toContain(".codepilot/rules/api-style.md");
  });

  it("keeps a pathless rule without description always-on (no regression)", () => {
    const cwd = workspaceWith({ "plain.md": "Always-on body.\n" });
    const { active, pullable } = partitionPathRules(loadPathRules(cwd), new Set());
    expect(active.map((r) => r.file)).toEqual(["plain.md"]);
    expect(pullable).toEqual([]);
  });

  it("keeps path-scoped activation semantics unchanged when description also present", () => {
    const cwd = workspaceWith({
      "scoped.md": "---\ndescription: DB migration rules\npaths: [db/**]\n---\nNever edit migrations by hand.\n",
    });
    const rules = loadPathRules(cwd);
    const miss = partitionPathRules(rules, new Set(["src/app.ts"]));
    expect(miss.active).toEqual([]);
    expect(miss.dormant.map((r) => r.file)).toEqual(["scoped.md"]);
    const hit = partitionPathRules(rules, new Set(["db/001_init.sql"]));
    expect(hit.active.map((r) => r.file)).toEqual(["scoped.md"]);
  });
});

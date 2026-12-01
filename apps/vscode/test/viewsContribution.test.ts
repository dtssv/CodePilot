import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// The chat views are gated by package.json `when` clauses on the
// `codepilot.panelPosition` context key. VS Code evaluates these before the
// extension activates (the key is only set in `activate`), so a clause that is
// true when the key is unset renders the wrong view on first open.

type Ctx = Record<string, string | undefined>;

const pkgPath = fileURLToPath(new URL("../package.json", import.meta.url));
const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
  contributes: { views: Record<string, Array<{ id: string; when?: string }>> };
};

function whenOf(viewId: string): string {
  for (const views of Object.values(pkg.contributes.views)) {
    for (const v of views) if (v.id === viewId) return v.when ?? "";
  }
  throw new Error(`view ${viewId} not contributed`);
}

/** Tiny evaluator for the `==` / `!=` / `!` / `&&` / `||` subset used here. */
function evalWhen(when: string, ctx: Ctx): boolean {
  return when.split("||").some((orTerm) =>
    orTerm.split("&&").every((andTerm) => {
      const term = andTerm.trim();
      const cmp = /^(\S+)\s*(==|!=)\s*'([^']*)'$/.exec(term);
      if (cmp) {
        const [, key, op, value] = cmp as unknown as [string, string, string, string];
        return op === "==" ? ctx[key] === value : ctx[key] !== value;
      }
      const neg = /^!(\S+)$/.exec(term);
      if (neg) return !ctx[neg[1]!];
      return Boolean(ctx[term]);
    }),
  );
}

const SIDES = ["left", "right", "top", "bottom"] as const;

describe("contributed chat views", () => {
  const chat = whenOf("codepilot.chatView");
  const dock = whenOf("codepilot.dock");

  it("shows the chat, not the dock anchor, before the context key is set", () => {
    const ctx: Ctx = {};
    expect(evalWhen(chat, ctx)).toBe(true);
    expect(evalWhen(dock, ctx)).toBe(false);
  });

  it("never shows both the chat and the dock anchor (or neither) in the primary container", () => {
    for (const side of SIDES) {
      const ctx: Ctx = { "codepilot.panelPosition": side };
      expect(evalWhen(chat, ctx)).toBe(side === "left");
      expect(evalWhen(dock, ctx)).toBe(side !== "left");
    }
  });

  it("gates the secondary-sidebar and panel chats on their own side", () => {
    const right = whenOf("codepilot.chatView.right");
    const panel = whenOf("codepilot.chatView.panel");
    for (const side of SIDES) {
      const ctx: Ctx = { "codepilot.panelPosition": side };
      expect(evalWhen(right, ctx)).toBe(side === "right");
      expect(evalWhen(panel, ctx)).toBe(side === "top" || side === "bottom");
    }
  });
});

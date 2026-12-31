import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  extractDeliveryRootsFromText,
  filterSpuriousWritablePaths,
  isLikelySpuriousWritablePath,
  isUnderDeliveryRoots,
  mergeDeliveryRoots,
  normalizeRoot,
  rootFromPathToken,
} from "@codepilot/platform/deliveryRoots.js";
import { guardDeliveryWrite } from "../src/shared.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

describe("deliveryRoots extraction", () => {
  const cwd = "/Users/me/workspace/app";

  it("defaults merge keeps cwd and adds absolute dirs", () => {
    const roots = mergeDeliveryRoots([cwd], ["/tmp/out", "/tmp/out/"]);
    expect(roots).toContain(normalizeRoot(cwd));
    expect(roots).toContain(normalizeRoot("/tmp/out"));
  });

  it("extracts absolute and relative path tokens as directory roots", () => {
    const text = "请把结果写到 /Users/me/web/test/index.html ，对比 ../shared/lib.ts";
    const found = extractDeliveryRootsFromText(text, cwd);
    // Absolute under a cwd sibling (/Users/me/workspace ↔ /Users/me/web) is kept.
    expect(found).toContain(normalizeRoot("/Users/me/web/test"));
    // Relative with a known extension is kept even if missing on disk.
    expect(found.some((r) => r.endsWith("shared") || r.includes("shared"))).toBe(true);
  });

  it("expands ~/ paths", () => {
    const r = rootFromPathToken("~/projects/foo/bar.ts", cwd);
    expect(r).toBe(normalizeRoot(resolve(homedir(), "projects/foo")));
  });

  it("ignores URLs", () => {
    expect(extractDeliveryRootsFromText("see https://example.com/a/b.html", cwd)).toEqual([]);
  });

  it("extracts 目录在:/abs/path without a space after the colon", () => {
    const found = extractDeliveryRootsFromText("请帮我复刻示例，目录在:/Users/me/web/testnn", cwd);
    expect(found).toContain(normalizeRoot("/Users/me/web/testnn"));
  });

  it("still ignores https:// after a colon", () => {
    expect(extractDeliveryRootsFromText("来源 https://api-docs.deepseek.com/zh-cn/news/news261017，目录在:/Users/me/web/testnn", cwd)).toEqual([
      normalizeRoot("/Users/me/web/testnn"),
    ]);
  });

  it("rejects prose slash-joins and /plan-style mode names", () => {
    const text = "compare claim/settle with attempt/claim; Seatbelt/bwrap; foo/bar; " + "config/mcp/plugins/skills; see /plan for the mode";
    const found = extractDeliveryRootsFromText(text, cwd);
    expect(found).toEqual([]);
  });

  it("keeps a relative path that exists on disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-del-"));
    mkdirSync(join(dir, "src", "components"), { recursive: true });
    writeFileSync(join(dir, "src", "components", "a.ts"), "export {}\n");
    const found = extractDeliveryRootsFromText("look at src/components/a.ts", dir);
    expect(found.some((r) => r.endsWith("components") || r.includes("components"))).toBe(true);
  });

  it("extracts quoted paths containing spaces and @-mentioned paths", () => {
    const base = mkdtempSync(join(tmpdir(), "cp-del-space-"));
    try {
      const dir = join(base, "my project");
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "note.txt");
      writeFileSync(file, "x");
      const quoted = extractDeliveryRootsFromText(`please read "${file}" first`, cwd);
      expect(quoted.some((r) => r.endsWith("my project") || r.includes("my project"))).toBe(true);
      const atDir = join(base, "atproject");
      mkdirSync(atDir, { recursive: true });
      const at = extractDeliveryRootsFromText(`inspect @${atDir}`, cwd);
      expect(at.some((r) => r.includes("atproject"))).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("isUnderDeliveryRoots matches children", () => {
    const roots = [normalizeRoot("/proj")];
    expect(isUnderDeliveryRoots("/proj/src/a.ts", roots, cwd)).toBe(true);
    expect(isUnderDeliveryRoots("/other/x.ts", roots, cwd)).toBe(false);
  });
});

describe("spurious writablePaths cleanup", () => {
  const cwd = resolve("/Users/me/workspace/CodePilot");

  it("flags prose slash-joins and /plan", () => {
    expect(isLikelySpuriousWritablePath(resolve(cwd, "attempt/claim"), cwd)).toBe(true);
    expect(isLikelySpuriousWritablePath(resolve("/plan"), cwd)).toBe(true);
    expect(isLikelySpuriousWritablePath(resolve(cwd, "Seatbelt/bwrap"), cwd)).toBe(true);
  });

  it("keeps real in-tree and existing home paths", () => {
    expect(isLikelySpuriousWritablePath(cwd, cwd)).toBe(false);
    expect(isLikelySpuriousWritablePath(join(cwd, "packages/core"), cwd)).toBe(false);
  });

  it("filterSpuriousWritablePaths drops the known false positives", () => {
    const webTest = resolve("/Users/me/web/test");
    const data = resolve("/data");
    const plan = resolve("/plan");
    const cleaned = filterSpuriousWritablePaths([cwd, resolve(cwd, "attempt/claim"), resolve(cwd, "config/mcp/plugins/skills"), plan, webTest, data], cwd);
    expect(cleaned).toContain(normalizeRoot(cwd));
    expect(cleaned).toContain(data);
    expect(cleaned).toContain(normalizeRoot(webTest));
    expect(cleaned.some((p) => p.includes("attempt/claim") || p.includes("attempt\\claim"))).toBe(false);
    expect(cleaned).not.toContain(plan);
  });
});

describe("guardDeliveryWrite", () => {
  const cwd = "/Users/me/workspace/app";

  function ctx(partial: Partial<ToolContext> = {}): ToolContext {
    return {
      cwd,
      artifact: async () => "art",
      readArtifact: async () => "",
      deliveryRoots: [normalizeRoot(cwd)],
      ...partial,
    };
  }

  it("allows writes under delivery roots", async () => {
    const r = await guardDeliveryWrite(ctx(), "src/a.ts");
    expect(r).toBeNull();
  });

  it("refuses writes outside when no askUser", async () => {
    const r = await guardDeliveryWrite(ctx(), "/tmp/elsewhere/x.ts");
    expect(r?.isError).toBe(true);
    expect(r?.content).toMatch(/delivery_root/);
  });

  it("exempts ~/.codepilot scratch paths", async () => {
    const scratch = resolve(homedir(), ".codepilot/projects/abc/scratch/s1");
    const r = await guardDeliveryWrite(ctx({ scratchDir: scratch }), resolve(scratch, "tmp.js"));
    expect(r).toBeNull();
  });

  it("asks and allows when user approves", async () => {
    const roots = [normalizeRoot(cwd)];
    const expanded: string[] = [];
    const r = await guardDeliveryWrite(
      ctx({
        deliveryRoots: roots,
        askUser: async () => ({
          delivery_root: "Allow this folder for this task",
        }),
        addDeliveryRoot: (dir) => {
          const m = mergeDeliveryRoots(roots, [dir]);
          roots.length = 0;
          roots.push(...m);
        },
        expandSandboxWritable: async (dir) => {
          expanded.push(dir);
        },
      }),
      "/tmp/elsewhere/x.ts",
    );
    expect(r).toBeNull();
    expect(roots.some((x) => x.includes("elsewhere") || x === normalizeRoot("/tmp/elsewhere"))).toBe(true);
    // Approving delivery root must also expand the OS sandbox jail.
    expect(expanded.some((d) => d.includes("elsewhere"))).toBe(true);
  });

  it("does not re-ask when the sandbox already allows the write", async () => {
    const roots = [normalizeRoot(cwd)];
    let asked = 0;
    const r = await guardDeliveryWrite(
      ctx({
        deliveryRoots: roots,
        askUser: async () => {
          asked += 1;
          return {
            delivery_root: "Cancel — write under existing delivery roots",
          };
        },
        addDeliveryRoot: (dir) => {
          const m = mergeDeliveryRoots(roots, [dir]);
          roots.length = 0;
          roots.push(...m);
        },
        sandbox: {
          mode: "workspace-write",
          network: false,
          writablePaths: ["/tmp/allowed"],
          denyPaths: [],
          writableRoots: ["/tmp/allowed"],
          cwd,
        },
      }),
      "/tmp/allowed/proj/a.ts",
    );
    expect(r).toBeNull();
    expect(asked).toBe(0);
    expect(roots.some((x) => x.includes("allowed"))).toBe(true);
  });
});

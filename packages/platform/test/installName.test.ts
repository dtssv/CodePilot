import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { assertInstallName, installChildPath, removeDirectChild } from "../src/installName.js";

const REJECTED = [".", "..", "", "a/b", "a\\b", "a:b", "foo/../bar", "．．"];

describe("install names", () => {
  it.each(REJECTED)("rejects %j", (name) => {
    expect(() => assertInstallName(name)).toThrow(/unsafe install name/);
  });

  it("accepts a plain directory name", () => {
    expect(assertInstallName("pdf-tools")).toBe("pdf-tools");
  });

  it("refuses to delete through a symlink or a case-folded sibling", async () => {
    const root = await mkdtemp(join(tmpdir(), "install-name-"));
    const outside = await mkdtemp(join(tmpdir(), "install-out-"));
    try {
      await writeFile(join(outside, "keep"), "yes");
      await symlink(outside, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
      await expect(removeDirectChild(root, "linked")).rejects.toThrow(/unsafe install name/);

      await mkdir(join(root, "pdf"));
      await writeFile(join(root, "pdf", "SKILL.md"), "x");
      await expect(installChildPath(root, "PDF")).rejects.toThrow(/unsafe install name/);
      await expect(removeDirectChild(root, "PDF")).rejects.toThrow(/unsafe install name/);
      expect(await removeDirectChild(root, "pdf")).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});

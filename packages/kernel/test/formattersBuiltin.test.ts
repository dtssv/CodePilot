// Builtin formatter detection: zero-config probing of project executables,
// config files and manifests; precedence over the chain; configured entries
// win per extension; disabled entries suppress same-named builtins.

import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPostWrite } from "@codepilot/workspace/postWrite.js";
import type { ToolContext } from "../src/types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function workspace(): string {
  const d = mkdtempSync(join(tmpdir(), "cp-fmtbuiltin-"));
  dirs.push(d);
  return d;
}

function toolCtx(cwd: string): ToolContext {
  return { cwd, sessionId: "t" } as unknown as ToolContext;
}

/** Drop a fake formatter into node_modules/.bin that appends a marker line
 * to the file in its last argument — exactly how a project-local bin behaves. */
function fakeBin(root: string, name: string, marker: string, exitCode = 0): void {
  const binDir = join(root, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  if (process.platform === "win32") {
    // Windows command lookup honours PATHEXT shims; a .cmd wrapper invokes a
    // Node implementation, which the formatter runner reaches through cmd.
    const action = exitCode === 0 ? `require("node:fs").appendFileSync(a[a.length - 1], ${JSON.stringify(`${marker}\n`)});` : `process.exit(${exitCode});`;
    writeFileSync(join(binDir, `${name}.cjs`), `const a = process.argv.slice(2);\n${action}\n`);
    writeFileSync(join(binDir, `${name}.cmd`), `@node "%~dp0${name}.cjs" %*\r\n`);
    return;
  }
  const exit = exitCode === 0 ? "" : `exit ${exitCode}\n`;
  const script = `#!/bin/sh\nfor last; do true; done\n${exit}echo "${marker}" >> "$last"\n`;
  writeFileSync(join(binDir, name), script);
  chmodSync(join(binDir, name), 0o755);
}

function pkgJson(root: string, deps: Record<string, string>): void {
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", devDependencies: deps }));
}

describe("builtin formatter detection", () => {
  it("formats with a project-local prettier when the manifest depends on it", async () => {
    const root = workspace();
    pkgJson(root, { prettier: "^3" });
    fakeBin(root, "prettier", "// prettied");
    const file = join(root, "a.ts");
    writeFileSync(file, "const x=1\n");
    const post = createPostWrite({});
    const note = await post([file], toolCtx(root));
    expect(readFileSync(file, "utf8")).toContain("// prettied");
    expect(note).toContain("reformatted by prettier");
  });

  it("stays silent when the manifest does not depend on prettier", async () => {
    const root = workspace();
    pkgJson(root, {});
    fakeBin(root, "prettier", "// prettied");
    const file = join(root, "a.ts");
    writeFileSync(file, "const x=1\n");
    const note = await createPostWrite({})([file], toolCtx(root));
    expect(readFileSync(file, "utf8")).not.toContain("// prettied");
    expect(note).toBe("");
  });

  it("activates biome only when biome.json opts the project in", async () => {
    const root = workspace();
    fakeBin(root, "biome", "// biomed");
    const file = join(root, "a.ts");
    writeFileSync(file, "const x=1\n");
    const post = createPostWrite({});
    expect(await post([file], toolCtx(root))).toBe("");
    expect(readFileSync(file, "utf8")).not.toContain("// biomed");
    writeFileSync(join(root, "biome.json"), "{}");
    const note = await post([file], toolCtx(root));
    expect(readFileSync(file, "utf8")).toContain("// biomed");
    expect(note).toContain("reformatted by biome");
  });

  it("lets a configured entry win over a detectable builtin for the same extension", async () => {
    const root = workspace();
    pkgJson(root, { prettier: "^3" });
    fakeBin(root, "prettier", "// prettied");
    const file = join(root, "a.ts");
    writeFileSync(file, "const x=1\n");
    const post = createPostWrite({
      formatters: {
        mine: {
          command: [process.execPath, "-e", "require('fs').appendFileSync(process.argv[1],'// mine\\n')", file],
          extensions: [".ts"],
        },
      },
    });
    await post([file], toolCtx(root));
    const content = readFileSync(file, "utf8");
    expect(content).toContain("// mine");
    expect(content).not.toContain("// prettied");
  });

  it("runs only the first successful formatter of the detected chain", async () => {
    const root = workspace();
    // prettier (dependency-gated) precedes biome in precedence; both detect.
    pkgJson(root, { prettier: "^3" });
    fakeBin(root, "prettier", "// prettied");
    fakeBin(root, "biome", "// biomed");
    writeFileSync(join(root, "biome.json"), "{}");
    const file = join(root, "a.ts");
    writeFileSync(file, "const x=1\n");
    const note = await createPostWrite({})([file], toolCtx(root));
    const content = readFileSync(file, "utf8");
    expect(content).toContain("// prettied");
    expect(content).not.toContain("// biomed");
    expect(note).toContain("reformatted by prettier");
    expect(note).not.toContain("biome");
  });

  it("falls to the next detected formatter when the earlier one exits non-zero", async () => {
    const root = workspace();
    pkgJson(root, { prettier: "^3" });
    fakeBin(root, "prettier", "// never", 2);
    fakeBin(root, "biome", "// biomed");
    writeFileSync(join(root, "biome.json"), "{}");
    const file = join(root, "a.ts");
    writeFileSync(file, "const x=1\n");
    const note = await createPostWrite({})([file], toolCtx(root));
    const content = readFileSync(file, "utf8");
    expect(content).not.toContain("// never");
    expect(content).toContain("// biomed");
    expect(note).toContain("formatter prettier failed");
    expect(note).toContain("reformatted by biome");
  });

  it("suppresses a builtin when a disabled configured entry carries its name", async () => {
    const root = workspace();
    pkgJson(root, { prettier: "^3" });
    fakeBin(root, "prettier", "// prettied");
    const file = join(root, "a.ts");
    writeFileSync(file, "const x=1\n");
    const post = createPostWrite({
      formatters: {
        prettier: { command: ["true"], extensions: [".ts"], disabled: true },
      },
    });
    expect(await post([file], toolCtx(root))).toBe("");
    expect(readFileSync(file, "utf8")).not.toContain("// prettied");
  });

  it("serves extensions no configured entry covers while configured ones stay custom", async () => {
    const root = workspace();
    // gofmt is a bare-executable builtin; the user entry covers .ts only.
    fakeBin(root, "gofmt", "// gofmtd");
    const go = join(root, "main.go");
    writeFileSync(go, "package main\n");
    const post = createPostWrite({
      formatters: {
        mine: { command: ["true"], extensions: [".ts"] },
      },
    });
    const note = await post([go], toolCtx(root));
    expect(readFileSync(go, "utf8")).toContain("// gofmtd");
    expect(note).toContain("reformatted by gofmt");
  });

  it("never walks past the workspace root for project opt-in files", async () => {
    const outer = workspace();
    const root = join(outer, "proj");
    mkdirSync(join(root, "src"), { recursive: true });
    // biome.json sits ABOVE the workspace root — global setup, not opt-in.
    writeFileSync(join(outer, "biome.json"), "{}");
    fakeBin(root, "biome", "// biomed");
    const file = join(root, "src", "a.ts");
    writeFileSync(file, "const x=1\n");
    const note = await createPostWrite({})([file], toolCtx(root));
    expect(note).toBe("");
    expect(readFileSync(file, "utf8")).not.toContain("// biomed");
  });

  it("detects opt-in config in a parent directory inside the workspace", async () => {
    const root = workspace();
    writeFileSync(join(root, "biome.json"), "{}");
    fakeBin(root, "biome", "// biomed");
    mkdirSync(join(root, "src", "deep"), { recursive: true });
    const file = join(root, "src", "deep", "a.ts");
    writeFileSync(file, "const x=1\n");
    const note = await createPostWrite({})([file], toolCtx(root));
    expect(readFileSync(file, "utf8")).toContain("// biomed");
    expect(note).toContain("reformatted by biome");
  });

  it("ignores files whose extension no builtin handles", async () => {
    const root = workspace();
    fakeBin(root, "gofmt", "// gofmtd");
    const file = join(root, "data.xyz");
    writeFileSync(file, "x\n");
    expect(await createPostWrite({})([file], toolCtx(root))).toBe("");
    expect(readFileSync(file, "utf8")).not.toContain("// gofmtd");
  });

  it("memoizes detection within a session across files in one directory", async () => {
    const root = workspace();
    pkgJson(root, { prettier: "^3" });
    fakeBin(root, "prettier", "// prettied");
    const a = join(root, "a.ts");
    const b = join(root, "b.ts");
    writeFileSync(a, "1\n");
    writeFileSync(b, "2\n");
    const note = await createPostWrite({})([a, b], toolCtx(root));
    expect(readFileSync(a, "utf8")).toContain("// prettied");
    expect(readFileSync(b, "utf8")).toContain("// prettied");
    expect(note.match(/reformatted by prettier/g)?.length).toBe(2);
  });
});

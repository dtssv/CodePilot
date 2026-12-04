// Zero-config formatter detection: when no configured formatter covers an
// extension, probe the project for well-known tools — executables on PATH
// (with the project's node_modules/.bin first), config files walked up from
// the file toward the workspace root, or manifest dependencies. Detection
// mirrors the editor ecosystem's own conventions: a formatter only activates
// when the project already carries its config or dependency, so a repo that
// never opted in is never reformatted by surprise.

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { commandOnPath, lspPath } from "./lsp.js";

export interface BuiltinProbe {
  /** Workspace root — the upward walk stops here. */
  root: string;
  /** Directory of the file being written. */
  fileDir: string;
  /** PATH including the project's node_modules/.bin. */
  pathEnv: NodeJS.ProcessEnv;
}

export interface BuiltinFormatter {
  name: string;
  extensions: readonly string[];
  /** argv with `$FILE` placeholder, or false when this project has not opted in. */
  detect: (probe: BuiltinProbe) => Promise<string[] | false>;
}

export function makeProbe(root: string, fileDir: string): BuiltinProbe {
  return { root, fileDir, pathEnv: { ...process.env, PATH: lspPath(root) } };
}

function onPath(probe: BuiltinProbe, bin: string): boolean {
  return commandOnPath(bin, probe.pathEnv);
}

/** Walk upward from fileDir collecting matching file paths. The walk stops
 * after the workspace root when the file lives inside it — config above the
 * root is the user's global setup, not this project's opt-in. Files written
 * outside the workspace walk their own ancestry to the filesystem root. */
function findUp(probe: BuiltinProbe, names: string[]): string[] {
  const found: string[] = [];
  const stop = resolve(probe.root);
  let dir = resolve(probe.fileDir);
  for (;;) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) found.push(candidate);
    }
    if (dir === stop) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return found;
}

async function readText(path: string): Promise<string> {
  return readFile(path, "utf8").catch(() => "");
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function hasDependency(manifest: Record<string, unknown>, name: string): boolean {
  for (const key of ["dependencies", "devDependencies", "peerDependencies"]) {
    const deps = manifest[key];
    if (typeof deps === "object" && deps !== null && name in (deps as Record<string, unknown>)) return true;
  }
  return false;
}

/** Plain executable lookup: active whenever the binary is on PATH. */
function executable(name: string, extensions: readonly string[], args: string[]): BuiltinFormatter {
  return {
    name,
    extensions,
    detect: async (probe) => (onPath(probe, name) ? [name, ...args] : false),
  };
}

const WEB_EXTENSIONS = [
  ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts",
  ".html", ".htm", ".css", ".scss", ".sass", ".less", ".vue", ".svelte",
  ".json", ".jsonc", ".yaml", ".yml", ".toml", ".xml", ".md", ".mdx",
  ".graphql", ".gql",
] as const;

const prettier: BuiltinFormatter = {
  name: "prettier",
  extensions: WEB_EXTENSIONS,
  detect: async (probe) => {
    if (!onPath(probe, "prettier")) return false;
    for (const file of findUp(probe, ["package.json"])) {
      if (hasDependency(await readJson(file), "prettier")) return ["prettier", "--write", "$FILE"];
    }
    return false;
  },
};

const oxfmt: BuiltinFormatter = {
  name: "oxfmt",
  extensions: [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"],
  detect: async (probe) => {
    if (!onPath(probe, "oxfmt")) return false;
    for (const file of findUp(probe, ["package.json"])) {
      if (hasDependency(await readJson(file), "oxfmt")) return ["oxfmt", "$FILE"];
    }
    return false;
  },
};

const biome: BuiltinFormatter = {
  name: "biome",
  extensions: WEB_EXTENSIONS,
  detect: async (probe) => {
    if (findUp(probe, ["biome.json", "biome.jsonc"]).length === 0) return false;
    return onPath(probe, "biome") ? ["biome", "format", "--write", "$FILE"] : false;
  },
};

const clangFormat: BuiltinFormatter = {
  name: "clang-format",
  extensions: [".c", ".cc", ".cpp", ".cxx", ".c++", ".h", ".hh", ".hpp", ".hxx", ".h++", ".ino"],
  detect: async (probe) => {
    if (findUp(probe, [".clang-format"]).length === 0) return false;
    return onPath(probe, "clang-format") ? ["clang-format", "-i", "$FILE"] : false;
  },
};

const ruff: BuiltinFormatter = {
  name: "ruff",
  extensions: [".py", ".pyi"],
  detect: async (probe) => {
    if (!onPath(probe, "ruff")) return false;
    for (const config of findUp(probe, ["pyproject.toml", "ruff.toml", ".ruff.toml"])) {
      if (!config.endsWith("pyproject.toml") || (await readText(config)).includes("[tool.ruff]")) {
        return ["ruff", "format", "$FILE"];
      }
    }
    for (const manifest of findUp(probe, ["requirements.txt", "pyproject.toml", "Pipfile"])) {
      if ((await readText(manifest)).includes("ruff")) return ["ruff", "format", "$FILE"];
    }
    return false;
  },
};

const uv: BuiltinFormatter = {
  name: "uv",
  extensions: [".py", ".pyi"],
  detect: async (probe) => (onPath(probe, "uv") ? ["uv", "format", "--", "$FILE"] : false),
};

const ocamlformat: BuiltinFormatter = {
  name: "ocamlformat",
  extensions: [".ml", ".mli"],
  detect: async (probe) => {
    if (findUp(probe, [".ocamlformat"]).length === 0) return false;
    return onPath(probe, "ocamlformat") ? ["ocamlformat", "-i", "$FILE"] : false;
  },
};

const pint: BuiltinFormatter = {
  name: "pint",
  extensions: [".php"],
  detect: async (probe) => {
    for (const file of findUp(probe, ["composer.json"])) {
      const json = await readJson(file);
      for (const key of ["require", "require-dev"]) {
        const deps = json[key];
        if (typeof deps === "object" && deps !== null && "laravel/pint" in (deps as Record<string, unknown>)) {
          return ["./vendor/bin/pint", "$FILE"];
        }
      }
    }
    return false;
  },
};

/**
 * Detection order is precedence: the first formatter that both matches the
 * extension and detects successfully runs; later ones never see the file.
 * Config/dependency-gated tools precede bare-executable ones so a project
 * that opted into a specific tool is not shadowed by a binary that merely
 * happens to be installed.
 */
export function builtinFormatters(): BuiltinFormatter[] {
  return [
    executable("gofmt", [".go"], ["-w", "$FILE"]),
    executable("mix", [".ex", ".exs", ".eex", ".heex", ".leex", ".neex", ".sface"], ["format", "$FILE"]),
    oxfmt,
    prettier,
    biome,
    executable("zig", [".zig", ".zon"], ["fmt", "$FILE"]),
    clangFormat,
    executable("ktlint", [".kt", ".kts"], ["-F", "$FILE"]),
    ruff,
    uv,
    executable("rubocop", [".rb", ".rake", ".gemspec", ".ru"], ["--autocorrect", "$FILE"]),
    executable("standardrb", [".rb", ".rake", ".gemspec", ".ru"], ["--fix", "$FILE"]),
    executable("htmlbeautifier", [".erb"], ["$FILE"]),
    executable("dart", [".dart"], ["format", "$FILE"]),
    ocamlformat,
    executable("terraform", [".tf", ".tfvars"], ["fmt", "$FILE"]),
    executable("latexindent", [".tex"], ["-w", "-s", "$FILE"]),
    executable("gleam", [".gleam"], ["format", "$FILE"]),
    executable("shfmt", [".sh", ".bash"], ["-w", "$FILE"]),
    executable("nixfmt", [".nix"], ["$FILE"]),
    executable("rustfmt", [".rs"], ["$FILE"]),
    pint,
    executable("ormolu", [".hs"], ["-i", "$FILE"]),
    executable("cljfmt", [".clj", ".cljs", ".cljc", ".edn"], ["fix", "--quiet", "$FILE"]),
    executable("dfmt", [".d"], ["-i", "$FILE"]),
  ];
}

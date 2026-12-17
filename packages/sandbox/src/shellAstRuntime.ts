// tree-sitter wasm runtime for shell command analysis. Initialization is
// kicked off at module evaluation; the wasm instantiation itself is fully
// synchronous (bytes read up front, compiled in-memory through the
// instantiateWasm hook), so the promise settles within a few microtasks of
// import — long before any I/O-driven command evaluation. Entry points and
// test setups that evaluate commands synchronously during startup must await
// `shellAstReady` first; `parseBash` asserts readiness loudly rather than
// degrading silently, because a not-ready call is a programming error in the
// startup ordering, not a runtime condition.
//
// Asset resolution has two planes: the compiled single-file binary carries
// the bytes as embedded `with { type: "file" }` assets (shellWasmVfs), while
// source checkouts and npm installs read them from the dependency packages
// in node_modules.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Parser, Language, type Tree } from "web-tree-sitter";
import { shellWasmVfs } from "./shellWasmVfs.generated.js";

// Minimal WebAssembly typing surface — the ES2022 lib does not declare it and
// the emscripten hook contract only needs these three shapes.
type WasmImports = Record<string, Record<string, unknown>>;
type WasmInstance = object;
type WasmModule = object;
declare const WebAssembly: {
  instantiate(
    bytes: Uint8Array,
    imports?: WasmImports,
  ): Promise<{ instance: WasmInstance; module: WasmModule }>;
  Module: new (bytes: Uint8Array) => object;
  Instance: new (module: object, imports?: WasmImports) => object;
};

function packageRoot(requireFn: NodeRequire, name: string): string {
  let dir = dirname(requireFn.resolve(name));
  for (let guard = 0; guard < 12; guard++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")) as { name?: string };
      if (pkg.name === name) return dir;
    } catch {
      /* keep walking up */
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`cannot locate package root for ${name}`);
}

function wasmBytes(kind: "parser" | "bash", packageName: string, file: string): Uint8Array {
  const embedded = shellWasmVfs[kind];
  if (embedded) return new Uint8Array(readFileSync(embedded));
  const requireFn = createRequire(import.meta.url);
  return new Uint8Array(readFileSync(join(packageRoot(requireFn, packageName), file)));
}

async function init(): Promise<{ parser: Parser; language: Language }> {
  const parserBytes = wasmBytes("parser", "web-tree-sitter", "web-tree-sitter.wasm");
  const bashBytes = wasmBytes("bash", "tree-sitter-bash", "tree-sitter-bash.wasm");
  type WasmSuccess = (instance: WasmInstance, module: WasmModule) => void;
  // Compile and instantiate in-thread: the async WebAssembly.instantiate
  // resolves off the main thread, stretching the init chain across event-loop
  // turns; the sync path keeps it microtask-length, so any module graph that
  // imports this file settles initialisation within the same import cascade.
  const parserModule = new WebAssembly.Module(parserBytes);
  await Parser.init({
    instantiateWasm: (imports: WasmImports, success: WasmSuccess) => {
      const instance = new WebAssembly.Instance(parserModule, imports);
      success(instance as WasmInstance, parserModule as WasmModule);
      return {};
    },
  } as Parameters<typeof Parser.init>[0]);
  const language = await Language.load(bashBytes);
  const parser = new Parser();
  parser.setLanguage(language);
  return { parser, language };
}

/** Settles once the tree-sitter runtime and bash grammar are usable. */
export const shellAstReady: Promise<{ parser: Parser; language: Language }> = init();

let cached: { parser: Parser; language: Language } | null = null;
void shellAstReady.then((ready) => {
  cached = ready;
});

/** Parse bash source into a tree-sitter syntax tree. Throws when the runtime
 * has not finished initializing — await `shellAstReady` in startup paths that
 * can evaluate commands synchronously. */
export function parseBash(src: string): Tree {
  if (!cached) {
    throw new Error(
      "shell AST runtime not initialized — await shellAstReady before evaluating commands",
    );
  }
  const tree = cached.parser.parse(src);
  if (!tree) throw new Error("tree-sitter returned no parse tree");
  return tree;
}

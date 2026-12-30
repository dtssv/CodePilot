import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

function payloadText(source: string | Uint8Array): string {
  return typeof source === "string" ? source : Buffer.from(source).toString("utf8");
}

function assertPlainSource(fileName: string, source: string | Uint8Array): void {
  const text = payloadText(source);
  if (text.startsWith("%TSD-Header") || text.includes("\u0000")) {
    throw new Error(`${fileName} is not source text`);
  }
}

/**
 * esbuild's chunk transform can read its own output back from a temp file.
 * Transparent-encryption hosts may return ciphertext for that read, and the
 * bundle in memory is no longer JavaScript. target esnext with minify off
 * skips that transform. The files are then rewritten from the in-memory
 * bundle and read back, so a bad write fails the build.
 */
function writePlainOutputs(): Plugin {
  let outDir = "";
  return {
    name: "write-plain-outputs",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    writeBundle(_options, bundle) {
      // Rollup writes the final generated bundle before writeBundle; rewrite
      // each file from the finalized in-memory bytes so a transparent-
      // encryption disk cannot leave ciphertext behind, then read it back.
      const files = new Map<string, string | Uint8Array>();
      for (const [fileName, item] of Object.entries(bundle)) {
        const source = item.type === "chunk" ? item.code : item.source;
        assertPlainSource(fileName, source);
        files.set(fileName, source);
      }
      for (const [fileName, source] of files) {
        const dest = resolve(outDir, fileName);
        mkdirSync(dirname(dest), { recursive: true });
        rmSync(dest, { force: true });
        writeFileSync(dest, source);
        const back = readFileSync(dest);
        const expected = Buffer.from(source);
        if (!back.equals(expected)) {
          throw new Error(`${fileName} changed between write and read`);
        }
      }
      const html = resolve(outDir, "index.html");
      assertPlainSource("index.html", readFileSync(html));
    },
  };
}

export default defineConfig({
  // Tailwind v4's bundled Lightning CSS optimizer flags the valid CSS Custom
  // Highlight API selectors `::highlight(cp-find*)` as unknown pseudo-elements.
  // The build already keeps CSS unminified (`build.minify: false`), so skip
  // that optimizer rather than fail/warn on valid highlight rules.
  plugins: [react(), tailwindcss({ optimize: false }), writePlainOutputs()],
  // Relative base so the built SPA works both when served over http
  // (`codepilot serve --web`) from `/` and when loaded via `file://` in the
  // desktop app (assets resolve next to index.html either way).
  base: "./",
  // Vite's chunk transpile asks esbuild for a sourcemap and JSON.parses it,
  // even when build.sourcemap is false. On transparent-encryption hosts that
  // map can come back as ciphertext.
  esbuild: {
    sourcemap: false,
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    // Any other target makes Vite run the esbuild chunk transform, which can
    // replace the bundle with ciphertext on an encrypted disk.
    target: "esnext",
    minify: false,
  },
  server: {
    // The protocol server (`codepilot serve --web`) allows the localhost
    // origin on its own port by default, so a dev server on a different port
    // must be added to its allowlist:
    // codepilot serve --web --allow-origin http://localhost:5173
    port: 5173,
    strictPort: false,
  },
});

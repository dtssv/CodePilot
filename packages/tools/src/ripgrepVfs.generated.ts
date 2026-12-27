// AUTO-GENERATED — do not edit by hand. Default (source/npm build): no ripgrep
// binary is embedded; the runtime resolves it from @vscode/ripgrep in
// node_modules. The packaging step (scripts/package/gen-ripgrep-vfs.mjs)
// overwrites the COMPILED output of this file so the target binary embeds in
// the Bun binary, and scripts/package/cli.mjs restores this empty shape after
// the compile.

export interface EmbeddedRipgrepBinary {
  path: string;
  sha256: string;
}

export const ripgrepVfs: { [target: string]: EmbeddedRipgrepBinary | undefined } = {};

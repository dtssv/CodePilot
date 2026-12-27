import { isolateTestHome } from "./isolate-test-home.mjs";

// Leaf tests exercise capability mechanics in throwaway homes. Trust-gate
// semantics themselves remain testable by deleting/overriding this variable in
// the specific test file, mirroring the core suite's setup contract.
isolateTestHome("codepilot-leaf-home-");
process.env.CODEPILOT_PROJECT_TRUST = "always";
process.env.ANTHROPIC_API_KEY = "";
process.env.OPENAI_API_KEY = "";
process.env.GITHUB_TOKEN = "";

// Shell command analysis is synchronous once its tree-sitter wasm runtime is
// ready; tests evaluate commands in the same tick they import modules.
await import("@codepilot/sandbox/shellAstRuntime.js").then((m) => m.shellAstReady).catch(() => undefined);

const { afterEach } = await import("vitest");
afterEach(async () => {
  try {
    const { releaseControlPlaceholders } = await import("@codepilot/sandbox/wrap.js");
    releaseControlPlaceholders();
  } catch {
    /* leaf packages that do not depend on the sandbox have nothing to release */
  }
});
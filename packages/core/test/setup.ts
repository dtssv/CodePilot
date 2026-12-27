// vitest setup: redirect HOME to a temp dir before session.ts is imported.
// This ensures SESSIONS_DIR lives under our temp dir, not the real ~/.codepilot.

import fc from "fast-check";
import { isolateTestHome } from "../../../scripts/isolate-test-home.mjs";

isolateTestHome("codepilot-home-");
// Legacy config/session suites create project resources in temp repos and
// exercise what those resources DO — the trust gate itself is tested in
// projectTrust.test.ts with the variable explicitly controlled.
process.env.CODEPILOT_PROJECT_TRUST = "always";
// Ensure no provider tries to call out to a real API during tests.
process.env.ANTHROPIC_API_KEY = "";
process.env.OPENAI_API_KEY = "";
process.env.GITHUB_TOKEN = "";

// fast-check defaults to a fresh random seed per run, which makes coverage of
// parser-adjacent files vary run to run (random adversarial inputs explore
// different branches) and breaks the per-file coverage ratchet's determinism
// assumption. Pin a fixed seed so coverage is a function of the code, not the
// draw. Bump the constant deliberately when fresh exploration is wanted.
fc.configureGlobal({ seed: 20261209 });

// Shell command analysis runs on a tree-sitter wasm runtime whose
// initialisation is kicked off at module load but settles asynchronously.
// Test bodies invoke it synchronously, so the suite blocks here until the
// runtime is usable — production command evaluation is always event-loop
// turns after process startup, but tests are not.
await import("@codepilot/sandbox/shellAstRuntime.js").then((m) => m.shellAstReady);

const { afterEach } = await import("vitest");
afterEach(async () => {
  const { releaseControlPlaceholders } = await import("@codepilot/sandbox/wrap.js");
  releaseControlPlaceholders();
});

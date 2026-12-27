// vitest setup: redirect HOME to a temp dir before session.ts is imported.
// This ensures SESSIONS_DIR lives under our temp dir, not the real ~/.codepilot.

import { isolateTestHome } from "../../../scripts/isolate-test-home.mjs";

isolateTestHome("codepilot-home-");
// Ensure no provider tries to call out to a real API during tests.
process.env.ANTHROPIC_API_KEY = "";
process.env.OPENAI_API_KEY = "";
process.env.GITHUB_TOKEN = "";

const { afterEach } = await import("vitest");
afterEach(async () => {
  try {
    const { releaseControlPlaceholders } = await import("@codepilot/sandbox/wrap.js");
    releaseControlPlaceholders();
  } catch {
    /* sdk resolves sandbox through core; skip cleanup if the leaf is absent */
  }
});

// vitest setup: redirect HOME to a temp dir before any module under test is
// imported — user-config writes (provider presets, credentials) must never
// touch the developer's real ~/.codepilot during tests.

import { isolateTestHome } from "../../../scripts/isolate-test-home.mjs";

isolateTestHome("codepilot-proto-home-");
process.env.ANTHROPIC_API_KEY = "";
process.env.OPENAI_API_KEY = "";
process.env.GITHUB_TOKEN = "";

const { afterEach } = await import("vitest");
afterEach(async () => {
  try {
    const { releaseControlPlaceholders } = await import("@codepilot/sandbox/wrap.js");
    releaseControlPlaceholders();
  } catch {
    /* protocol does not depend on the sandbox package */
  }
});

// The provider catalog refreshes from GitHub when no cache exists — under a
// fresh temp HOME every test process would otherwise hit the network (slow,
// flaky, and not hermetic). Point at a fast-fail loopback so the bundled
// seed fallback engages immediately.
process.env.CODEPILOT_CATALOG_BASE_URL = "http://127.0.0.1:1";

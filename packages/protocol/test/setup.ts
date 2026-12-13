// vitest setup: redirect HOME to a temp dir before any module under test is
// imported — user-config writes (provider presets, credentials) must never
// touch the developer's real ~/.codepilot during tests.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempHome = mkdtempSync(join(tmpdir(), "codepilot-proto-home-"));
process.env.HOME = tempHome;
process.env.CODEPILOT_HOME = tempHome;
process.env.USERPROFILE = tempHome;
process.env.ANTHROPIC_API_KEY = "";
process.env.OPENAI_API_KEY = "";
process.env.GITHUB_TOKEN = "";

// The provider catalog refreshes from GitHub when no cache exists — under a
// fresh temp HOME every test process would otherwise hit the network (slow,
// flaky, and not hermetic). Point at a fast-fail loopback so the bundled
// seed fallback engages immediately.
process.env.CODEPILOT_CATALOG_BASE_URL = "http://127.0.0.1:1";

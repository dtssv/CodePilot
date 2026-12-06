// vitest setup: redirect HOME to a temp dir before session.ts is imported.
// This ensures SESSIONS_DIR lives under our temp dir, not the real ~/.codepilot.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempHome = mkdtempSync(join(tmpdir(), "codepilot-home-"));
process.env.HOME = tempHome;
process.env.CODEPILOT_HOME = tempHome;
// Legacy config/session suites create project resources in temp repos and
// exercise what those resources DO — the trust gate itself is tested in
// projectTrust.test.ts with the variable explicitly controlled.
process.env.CODEPILOT_PROJECT_TRUST = "always";
process.env.USERPROFILE = tempHome;
// Ensure no provider tries to call out to a real API during tests.
process.env.ANTHROPIC_API_KEY = "";
process.env.OPENAI_API_KEY = "";
process.env.GITHUB_TOKEN = "";

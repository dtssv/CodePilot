import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Leaf tests exercise capability mechanics in throwaway homes. Trust-gate
// semantics themselves remain testable by deleting/overriding this variable in
// the specific test file, mirroring the core suite's setup contract.
const tempHome = mkdtempSync(join(tmpdir(), "codepilot-leaf-home-"));
process.env.HOME = tempHome;
process.env.CODEPILOT_HOME = tempHome;
process.env.USERPROFILE = tempHome;
process.env.CODEPILOT_PROJECT_TRUST = "always";
process.env.ANTHROPIC_API_KEY = "";
process.env.OPENAI_API_KEY = "";
process.env.GITHUB_TOKEN = "";

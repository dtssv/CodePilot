// vitest setup: redirect HOME to a temp dir before any session machinery is
// imported. Eval runners execute real sessions; without this their JSONL,
// sidecars and index rows land in the developer's real ~/.codepilot/sessions
// and flood the interactive session picker with eval noise.

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempHome = mkdtempSync(join(tmpdir(), "codepilot-eval-home-"));
process.env.HOME = tempHome;
process.env.CODEPILOT_HOME = tempHome;
process.env.USERPROFILE = tempHome;
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";

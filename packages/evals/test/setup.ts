// vitest setup: redirect HOME to a temp dir before any session machinery is
// imported. Eval runners execute real sessions; without this their JSONL,
// sidecars and index rows land in the developer's real ~/.codepilot/sessions
// and flood the interactive session picker with eval noise.

import { isolateTestHome } from "../../../scripts/isolate-test-home.mjs";

isolateTestHome("codepilot-eval-home-");
// Chrome's remote-debugging gate on Windows rejects its temp profile when
// USERPROFILE is the redirected test home. Restore the real account home for
// the browser process while CODEPILOT_HOME stays pointed at the temp dir.
if (process.platform === "win32" && process.env.CODEPILOT_REAL_HOME) {
  process.env.USERPROFILE = process.env.CODEPILOT_REAL_HOME;
  process.env.HOME = process.env.CODEPILOT_REAL_HOME;
}
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || "";
process.env.OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";

const { afterEach } = await import("vitest");
afterEach(async () => {
  const { releaseControlPlaceholders } = await import("@codepilot/sandbox/wrap.js");
  releaseControlPlaceholders();
});

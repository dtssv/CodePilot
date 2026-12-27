// Redirect the process home used by tests onto a throwaway directory.
// Call this before any module reads ~/.codepilot. CODEPILOT_REAL_HOME keeps
// the developer home so later checks can refuse to touch it.

import { mkdtempSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export function isolateTestHome(prefix) {
  const realHome =
    process.env.CODEPILOT_REAL_HOME?.trim() ||
    process.env.USERPROFILE?.trim() ||
    process.env.HOME?.trim() ||
    homedir();
  process.env.CODEPILOT_REAL_HOME = realHome;
  const tempHome = mkdtempSync(join(tmpdir(), prefix));
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
  process.env.CODEPILOT_HOME = tempHome;
  // Tests must not write the developer's OS keychain.
  process.env.CODEPILOT_KEYCHAIN = "off";
  return tempHome;
}

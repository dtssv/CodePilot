// Chrome's remote-debugging gate on Windows rejects a profile when the
// process USERPROFILE is a temporary directory (the shared leaf test setup
// redirects HOME/USERPROFILE). The browser itself needs no CodePilot state,
// so point it at the real account home while keeping CODEPILOT_HOME redirected.
if (process.platform === "win32") {
  const realHome = process.env.CODEPILOT_REAL_HOME?.trim();
  if (realHome) {
    process.env.USERPROFILE = realHome;
    process.env.HOME = realHome;
  }
}

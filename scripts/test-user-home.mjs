// Resolve the temporary home a test is allowed to read and write.
// Suite setup points CODEPILOT_HOME at that directory and records the
// developer home in CODEPILOT_REAL_HOME.

import { join, resolve } from "node:path";

function samePath(a, b) {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

export function testUserHome() {
  const home = process.env.CODEPILOT_HOME?.trim();
  if (!home) {
    throw new Error("CODEPILOT_HOME must point at the test temporary directory");
  }
  const real = process.env.CODEPILOT_REAL_HOME?.trim();
  if (real && samePath(home, real)) {
    throw new Error("tests must not read or write the real user directory");
  }
  return home;
}

export function testUserConfigPath() {
  return join(testUserHome(), ".codepilot", "config.json");
}

/** The running build's version fact, read once from package.json. Kept in the
 * contracts layer because both the telemetry stamping path and config's
 * self-update check consume it — neither may depend on the other for a
 * constant. */

import { createRequire } from "node:module";

/** Resolve package.json even when bundled to CJS (import.meta.url may be empty). */
function readCoreVersion(): string {
  try {
    const url = import.meta.url;
    if (typeof url === "string" && url.length > 0) {
      const req = createRequire(url);
      try {
        return (req("../package.json") as { version?: string | undefined }).version ?? "0.0.0";
      } catch {
        return (
          (
            req("@codepilot/core/package.json") as {
              version?: string | undefined;
            }
          ).version ?? "0.0.0"
        );
      }
    }
  } catch {
    /* bundled CJS without import.meta shim */
  }
  try {
    const req = createRequire(`${process.cwd()}/`);
    return (req("@codepilot/core/package.json") as { version?: string | undefined }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** `@codepilot/core` version embedded on every persisted event. */
export const CORE_VERSION: string = readCoreVersion();

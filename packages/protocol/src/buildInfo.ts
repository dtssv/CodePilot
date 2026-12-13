/**
 * Build identity embedded into packaged artifacts (Bun-compiled CLI binary,
 * IDE-plugin `codepilot-cli.cjs`) at package time via bundler `define`
 * injection. The daemon writes these values into `~/.codepilot/serve.json`
 * so clients can compare build freshness across binaries ("voting"): a
 * strictly-newer binary may replace a running daemon; equal or older never
 * does, which makes the shared daemon converge to the newest build on the
 * machine.
 *
 * Injected values are decimal-millisecond / short-sha string literals
 * substituted for the `__CODEPILOT_BUILD_TIME__` / `__CODEPILOT_BUILD_SHA__`
 * identifiers by the packaging scripts. In a plain `tsc` build (dev, npm)
 * nothing is injected: the identifiers stay undeclared at runtime and both
 * values fall back — buildTime 0 means "dev build, unknown freshness". A dev
 * build is NEVER auto-replaced and never wins a vote: freshness is simply not
 * comparable for unpackaged source runs.
 */

declare const __CODEPILOT_BUILD_TIME__: string | undefined;
declare const __CODEPILOT_BUILD_SHA__: string | undefined;

function readBuildTime(): number {
  try {
    if (typeof __CODEPILOT_BUILD_TIME__ !== "undefined") {
      const n = Number(__CODEPILOT_BUILD_TIME__);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
  } catch {
    /* fall through — untreated as dev */
  }
  return 0;
}

function readBuildSha(): string {
  try {
    if (typeof __CODEPILOT_BUILD_SHA__ !== "undefined") return String(__CODEPILOT_BUILD_SHA__);
  } catch {
    /* fall through */
  }
  return "";
}

/** Milliseconds since epoch when this binary/bundle was packaged; 0 = dev build. */
export const BUILD_TIME: number = readBuildTime();
/** Short git sha of the packaged commit, when known. */
export const BUILD_SHA: string = readBuildSha();

/**
 * Payload printed by `codepilot --build-info` and consumed by probes comparing
 * daemon-binary freshness. Keep it one-line JSON: the probe parses stdout of
 * an arbitrary (possibly legacy) binary, so the shape must stay trivial.
 */
export function buildInfoPayload(version?: string): string {
  return JSON.stringify({
    buildTime: BUILD_TIME,
    buildSha: BUILD_SHA,
    version: version ?? "",
  });
}

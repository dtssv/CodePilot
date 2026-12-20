/** Controlled-browser configuration. Opt-in end to end: `enabled` defaults
 * false because a driven browser carries login state and acts on the real
 * web — a fundamentally different risk profile from static web_fetch. */
export interface BrowserConfig {
  /** Master switch, default false. When false the browser tools are not
   * registered at all. */
  enabled?: boolean;
  /** Backend selection. `auto` picks playwright (controlled Chromium) today;
   * `desktop` arrives with the second-phase visible backend. */
  backend?: "auto" | "playwright" | "desktop";
  /** Run the controlled browser headless (default true). */
  headless?: boolean;
  /** Explicit browser executable. Falls back to CODEPILOT_BROWSER_EXECUTABLE,
   * then well-known system browser paths, then the user's Playwright cache.
   * A missing binary is an actionable error, never an implicit download. */
  executablePath?: string;
  /** Browser profile isolation. `isolated` (default) uses a throwaway
   * profile; `persistent` reuses cookies/login state across sessions and
   * must be a conscious choice. */
  profile?: "isolated" | "persistent";
  /** Allow navigation to loopback / LAN addresses (default false). */
  allowLocal?: boolean;
  /** Hard allowlist of navigable domains, suffix-matched. Empty = all
   * non-blocked domains allowed. */
  allowedDomains?: string[];
  /** Domains always refused, suffix-matched (wins over allowedDomains). */
  blockedDomains?: string[];
  /** `browser_evaluate` posture: `ask` (default) routes through execute-tier
   * approval; `deny` refuses the tool outright. */
  evaluate?: "ask" | "deny";
  /** Forward proxy embedded in the daemon's listener so a remote desktop
   * client's visible browser egresses from the daemon network — `localhost`
   * in the browser means the daemon host. Shares the daemon token as its
   * credential; default on when the browser feature is enabled. */
  tunnel?: boolean;
  /** Byte cap for browser-produced file artifacts (default 5 MiB). */
  maxFileBytes?: number;
}

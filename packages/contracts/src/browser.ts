/** Controlled-browser configuration. Opt-in end to end: `enabled` defaults
 * false because a driven browser carries login state and acts on the real
 * web — a fundamentally different risk profile from static web_fetch. */
export interface BrowserConfig {
  /** Master switch, default false. When false the browser tools are not
   * registered at all. */
  enabled?: boolean | undefined;
  /** Backend selection. `auto` picks playwright (controlled Chromium) today;
   * `desktop` arrives with the second-phase visible backend. */
  backend?: "auto" | "playwright" | "desktop" | undefined;
  /** Run the controlled browser headless (default true). */
  headless?: boolean | undefined;
  /** Explicit browser executable. Falls back to CODEPILOT_BROWSER_EXECUTABLE,
   * then well-known system browser paths, then the user's Playwright cache.
   * A missing binary is an actionable error, never an implicit download. */
  executablePath?: string | undefined;
  /** Browser profile isolation. `isolated` (default) uses a throwaway
   * profile; `persistent` reuses cookies/login state across sessions and
   * must be a conscious choice. */
  profile?: "isolated" | "persistent" | undefined;
  /** Allow navigation to loopback / LAN addresses (default false). */
  allowLocal?: boolean | undefined;
  /** Hard allowlist of navigable domains, suffix-matched. Empty = all
   * non-blocked domains allowed. */
  allowedDomains?: string[] | undefined;
  /** Domains always refused, suffix-matched (wins over allowedDomains). */
  blockedDomains?: string[] | undefined;
  /** `browser_evaluate` posture: `allow` (default) runs under the browser
   * auto-allow policy like the other verbs; `ask` hard-asks on every call;
   * `deny` refuses the tool outright. */
  evaluate?: "allow" | "ask" | "deny" | undefined;
  /** Forward proxy embedded in the daemon's listener so a remote desktop
   * client's visible browser egresses from the daemon network — `localhost`
   * in the browser means the daemon host. Shares the daemon token as its
   * credential; default on when the browser feature is enabled. */
  tunnel?: boolean | undefined;
  /** Byte cap for browser-produced file artifacts (default 5 MiB). */
  maxFileBytes?: number | undefined;
  /** Unpacked browser-extension directories loaded into the controlled
   * browser at launch (playwright backend: Chromium `--load-extension`;
   * desktop backend: Electron `session.loadExtension`, MV3 subset). Paths
   * must be absolute. Extensions run with their declared permissions inside
   * the controlled browser only — loading one is a conscious trust decision. */
  extensions?: string[] | undefined;
  /** Where links clicked in the transcript open. `browser` (default) routes
   * them into the in-app browser panel on desktop surfaces — visible,
   * controllable, and agent-reachable; `system` hands them to the OS default
   * browser. Only meaningful where an in-app browser panel exists. */
  openLinksIn?: "system" | "browser" | undefined;
}

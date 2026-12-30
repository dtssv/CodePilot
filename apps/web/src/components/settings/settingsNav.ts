/** Navigate the lazily mounted Settings panel to a section.
 *
 * SettingsPanel is code-split and stays unmounted until first open. Keep the
 * latest requested section pending until the panel mounts so a section opened
 * in the same tick as the open signal is not lost while its chunk loads. */

let pendingSection: string | undefined;

export function dispatchSettingsNav(section: string): void {
  pendingSection = section;
  window.dispatchEvent(new CustomEvent("codepilot:settings-nav", { detail: { section } }));
}

export function consumePendingSettingsNav(): string | undefined {
  const section = pendingSection;
  pendingSection = undefined;
  return section;
}

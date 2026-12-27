/** Start the engine self-update watcher unless the host disabled updates. */
export function startDesktopUpdateWatcher(): void {
  if (process.env.CODEPILOT_SKIP_UPDATE === "1" || process.env.CODEPILOT_NO_UPDATE === "1") {
    return;
  }
  void import("@codepilot/core")
    .then((core) => {
      core.startSelfUpdateWatcher();
    })
    .catch(() => undefined);
}

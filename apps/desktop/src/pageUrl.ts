import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ServeInfo } from "@codepilot/protocol/serve-info";

/** The SPA page URL (file://) wired to auto-connect to the daemon over ws. */
export function pageUrl(webRoot: string, info: ServeInfo, folder: string | null): string {
  const indexUrl = pathToFileURL(join(webRoot, "index.html"));
  const wsBase = info.url.replace(/[?#].*$/, "");
  const q = new URLSearchParams({ layout: "web", desktop: "1", ws: wsBase });
  if (folder) q.set("cwd", folder);
  if (info.token) q.set("token", info.token);
  indexUrl.search = q.toString();
  return indexUrl.toString();
}

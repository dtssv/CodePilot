// Session factory facade: creation, catalog operations, and recovery.

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { registerSessionDeleteArtifactsGc } from "@codepilot/session-store/sessionIo.js";
import { gcProjectArtifacts } from "@codepilot/workspace/artifactGc.js";
import { registerPluginCatalogLoader } from "@codepilot/plugins/marketplace.js";
import { registerMcpCatalogLoader } from "@codepilot/mcp/mcpRegistry.js";
import { wireDetachedChildEntry } from "@codepilot/subagent/detachedSpawn.js";
import { loadCatalogDocument } from "@codepilot/providers/remoteCatalog.js";

registerSessionDeleteArtifactsGc(async (cwd) => {
  await gcProjectArtifacts(cwd);
});
registerPluginCatalogLoader(<T>(kind: string, opts?: { force?: boolean | undefined }) => loadCatalogDocument<T>(kind as never, opts));
registerMcpCatalogLoader(<T>(kind: string, opts?: { force?: boolean | undefined }) => loadCatalogDocument<T>(kind as never, opts));
{
  const sibling = fileURLToPath(new URL("./detachedChild.js", import.meta.url));
  if (existsSync(sibling)) {
    wireDetachedChildEntry(sibling);
  } else {
    const source = fileURLToPath(new URL("./detachedChild.ts", import.meta.url));
    wireDetachedChildEntry(source, { source: true });
  }
}

export type { RichSessionSummary } from "@codepilot/session-store/derivedIndex.js";
export * from "./sessionCreate.js";
export * from "./sessionCatalog.js";
export * from "./sessionRecovery.js";

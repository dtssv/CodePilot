import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { gcProjectArtifacts, sessionIdsInProject, collectSessionArtifactRefs } from "@codepilot/workspace/artifactGc.js";
import { projectStatePath } from "@codepilot/paths/projectState.js";

it("debug sweep", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "proj-"));
  const store = new ArtifactStore(projectStatePath(cwd, "artifacts"));
  await store.init();
  const ref = await store.write("orphan");
  const ids = await sessionIdsInProject(cwd);
  console.log("sessions-in-project:", ids);
  for (const id of ids) {
    console.log(id, "refs:", [...await collectSessionArtifactRefs(id)]);
  }
  console.log("mtime:", await store.mtimeMs(ref), "delta:", Date.now() - (await store.mtimeMs(ref) ?? 0));
  const res = await gcProjectArtifacts(cwd, { youthGraceMs: 0 });
  console.log("removed:", res.removed, "scanned:", res.scanned, "referenced:", res.referenced);
});

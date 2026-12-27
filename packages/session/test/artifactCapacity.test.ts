// Capacity dimension of artifact GC: the store is hard-bounded in total
// bytes. Eviction is oldest-mtime-first with a tombstone so readers can tell
// "evicted for capacity" apart from "never existed" — capacity eviction may
// hit referenced artifacts (backstop semantics), so honesty in the error
// path is the contract.
import { mkdtempSync, writeFileSync, utimesSync, mkdirSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { gcProjectArtifacts } from "@codepilot/workspace/artifactGc.js";
import { projectStatePath } from "@codepilot/platform/projectState.js";
import { SESSIONS_DIR, sessionPath } from "../src/sessionUtils.js";

async function setup() {
  const cwd = mkdtempSync(join(tmpdir(), "artcap-proj-"));
  const store = new ArtifactStore(projectStatePath(cwd, "artifacts"));
  await store.init();
  return { cwd, store };
}

function age(cwd: string, ref: string, msBack: number): void {
  const hash = ref.slice(4);
  const t = new Date(Date.now() - msBack);
  utimesSync(join(projectStatePath(cwd, "artifacts"), `${hash}.txt`), t, t);
}

function writeSessionReferencing(id: string, cwd: string, ref: string): void {
  mkdirSync(SESSIONS_DIR, { recursive: true });
  writeFileSync(sessionPath(id), `${JSON.stringify({ type: "tool_result", artifactRef: ref })}\n`);
  writeFileSync(join(SESSIONS_DIR, `${id}.cwd`), cwd);
}

const GRACE = 10 * 60 * 1000;

describe("artifact capacity eviction", () => {
  it("evicts oldest-first until under the ceiling, tombstoned and reported", async () => {
    const { cwd, store } = await setup();
    const old1 = await store.write("x".repeat(500));
    const old2 = await store.write("y".repeat(500));
    const young = await store.write("z".repeat(500));
    age(cwd, old1, 3 * GRACE);
    age(cwd, old2, 2 * GRACE);
    // young stays within grace (just written).
    // Orphan sweep would take old1/old2 — so reference all three to isolate
    // the capacity pass from the orphan pass.
    mkdirSync(SESSIONS_DIR, { recursive: true });
    writeFileSync(sessionPath("cap-sess"), `${[old1, old2, young].map((r) => JSON.stringify({ type: "tool_result", artifactRef: r })).join("\n")}\n`);
    writeFileSync(join(SESSIONS_DIR, "cap-sess.cwd"), cwd);

    const res = await gcProjectArtifacts(cwd, { maxTotalBytes: 1100 });
    // 1500 total > 1100 ceiling: oldest (old1, 500b) evicted → 1000 ≤ 1100 stops.
    expect(res.capacityEvicted).toEqual([old1]);
    expect(res.removed).toEqual([]); // all referenced — nothing orphaned
    expect(await store.read(old2)).toBe("y".repeat(500));

    // Honest error path: evicted reads say capacity, not "never existed".
    await expect(store.read(old1)).rejects.toThrow(/evicted for capacity/);
    // Tombstone is a sidecar, invisible to the artifact listing.
    const names = readdirSync(join(projectStatePath(cwd, "artifacts")));
    expect(names.some((n) => n.endsWith(".evicted"))).toBe(true);
    expect((await store.list()).length).toBe(2);
  });

  it("never evicts inside the write→reference grace window even over capacity", async () => {
    const { cwd, store } = await setup();
    const young = await store.write("z".repeat(500));
    writeSessionReferencing("cap-grace", cwd, young);
    const res = await gcProjectArtifacts(cwd, { maxTotalBytes: 1 });
    expect(res.capacityEvicted).toEqual([]);
    expect(await store.read(young)).toBe("z".repeat(500));
  });

  it("a never-written ref keeps the ambiguous message — eviction is the only capacity claim", async () => {
    const { store } = await setup();
    await expect(store.read(`art_${"0".repeat(64)}`)).rejects.toThrow(/reclaimed or never existed/);
  });

  it("stale tombstones are pruned; fresh ones survive", async () => {
    const { cwd, store } = await setup();
    const ref = await store.write("doomed");
    writeSessionReferencing("cap-tomb", cwd, ref);
    age(cwd, ref, 3 * GRACE);
    await gcProjectArtifacts(cwd, { maxTotalBytes: 1 });
    const dir = join(projectStatePath(cwd, "artifacts"));
    const tombstone = readdirSync(dir).find((n) => n.endsWith(".evicted"))!;
    expect(tombstone).toBeDefined();
    // Age the tombstone past its 30d TTL — next sweep prunes it.
    const ancient = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    utimesSync(join(dir, tombstone), ancient, ancient);
    await gcProjectArtifacts(cwd, { maxTotalBytes: 1 });
    expect(readdirSync(dir).filter((n) => n.endsWith(".evicted"))).toEqual([]);
  });

  it("dryRun never capacity-evicts", async () => {
    const { cwd, store } = await setup();
    const ref = await store.write("x".repeat(500));
    writeSessionReferencing("cap-dry", cwd, ref);
    age(cwd, ref, 3 * GRACE);
    const res = await gcProjectArtifacts(cwd, {
      maxTotalBytes: 1,
      dryRun: true,
    });
    expect(res.capacityEvicted).toEqual([]);
    expect(await store.read(ref)).toBe("x".repeat(500));
  });
});

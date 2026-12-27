// Artifact lifecycle contract: writes publish atomically (tmp files never
// visible as artifacts, content always whole), and GC never sweeps an
// artifact inside the write→reference causal window — the artifact is
// written first and its reference lands in a session JSONL after.
import { mkdtempSync, readdirSync, writeFileSync, utimesSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArtifactStore } from "@codepilot/workspace/artifacts.js";
import { artifactSweepIntervalMs, gcProjectArtifacts, sweepArtifactStores } from "@codepilot/workspace/artifactGc.js";
import { projectStatePath, projectsStateRoot } from "@codepilot/platform/projectState.js";
import { SESSIONS_DIR, sessionPath, historyArchivePath } from "../src/sessionUtils.js";
import { freezeSession } from "@codepilot/session-store/compression.js";
import { mkdir } from "node:fs/promises";

describe("artifact write atomicity", () => {
  it("publishes no tmp files and the data is whole under the hash name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "art-"));
    const store = new ArtifactStore(join(dir, "store"));
    const ref = await store.write("payload-bytes", "hint");
    const names = readdirSync(join(dir, "store"));
    expect(names.filter((n) => n.includes(".tmp-"))).toEqual([]);
    expect(await store.read(ref)).toBe("payload-bytes");
  });

  it("concurrent duplicate writes converge to one readable artifact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "art-"));
    const store = new ArtifactStore(join(dir, "store"));
    const [r1, r2] = await Promise.all([store.write("same"), store.write("same")]);
    expect(r1).toBe(r2);
    expect(await store.read(r1)).toBe("same");
    expect(readdirSync(join(dir, "store")).filter((n) => n.includes(".tmp-"))).toEqual([]);
  });
});

describe("artifact GC lifecycle", () => {
  async function setup() {
    const cwd = mkdtempSync(join(tmpdir(), "artgc-proj-"));
    const store = new ArtifactStore(projectStatePath(cwd, "artifacts"));
    await store.init();
    return { cwd, store };
  }

  function writeSessionReferencing(id: string, cwd: string, ref: string): void {
    mkdirSync(SESSIONS_DIR, { recursive: true });
    const lines = [JSON.stringify({ type: "tool_result", artifactRef: ref })].join("\n");
    writeFileSync(sessionPath(id), `${lines}\n`);
    writeFileSync(join(SESSIONS_DIR, `${id}.cwd`), cwd);
  }

  it("youth protection: an unreferenced but young artifact survives the sweep", async () => {
    const { cwd, store } = await setup();
    const ref = await store.write(`young-orphan-${Math.random()}`);
    const res = await gcProjectArtifacts(cwd);
    expect(res.removed).toEqual([]);
    expect(typeof (await store.read(ref))).toBe("string");
  });

  it("aged orphans are swept; referenced artifacts survive regardless of age", async () => {
    const { cwd, store } = await setup();
    const orphanRef = await store.write(`aged-orphan-${Math.random()}`);
    const keptRef = await store.write(`referenced-${Math.random()}`);
    writeSessionReferencing("sess-test-1", cwd, keptRef);
    // Age both files past the grace window.
    const past = new Date(Date.now() - 20 * 60 * 1000);
    for (const ref of [orphanRef, keptRef]) {
      const hash = ref.slice(4);
      utimesSync(join(projectStatePath(cwd, "artifacts"), `${hash}.txt`), past, past);
    }
    const res = await gcProjectArtifacts(cwd);
    expect(res.removed).toEqual([orphanRef]);
    expect(typeof (await store.read(keptRef))).toBe("string");
  });

  it("youthGraceMs: 0 disables the protection for deterministic sweeping", async () => {
    const { cwd, store } = await setup();
    const ref = await store.write(`orphan-${Math.random()}`);
    const res = await gcProjectArtifacts(cwd, { youthGraceMs: 0 });
    expect(res.removed).toEqual([ref]);
  });

  it("cold-compressed sessions still protect their artifact references", async () => {
    const { cwd, store } = await setup();
    const ref = await store.write(`cold-referenced-${Math.random()}`);
    writeSessionReferencing("sess-cold-1", cwd, ref);
    // Freeze the session: plaintext disappears, only .jsonl.br remains. The
    // reference must still count — cold storage is not deletion.
    expect(await freezeSession("sess-cold-1")).toBe(true);
    const past = new Date(Date.now() - 20 * 60 * 1000);
    const hash = ref.slice(4);
    utimesSync(join(projectStatePath(cwd, "artifacts"), `${hash}.txt`), past, past);
    const res = await gcProjectArtifacts(cwd);
    expect(res.referenced).toBeGreaterThan(0);
    expect(res.removed).toEqual([]);
    expect(typeof (await store.read(ref))).toBe("string");
  });

  it("refs rendered into the compaction history archive still protect artifacts", async () => {
    const { cwd, store } = await setup();
    const ref = await store.write(`archive-referenced-${Math.random()}`);
    // The active JSONL no longer mentions the ref (its turn was compacted
    // away), but the Markdown archive keeps the read_artifact hint verbatim.
    mkdirSync(SESSIONS_DIR, { recursive: true });
    writeFileSync(sessionPath("sess-arch-1"), `${JSON.stringify({ type: "message", role: "user", id: "m1", content: [] })}\n`);
    writeFileSync(join(SESSIONS_DIR, "sess-arch-1.cwd"), cwd);
    writeFileSync(historyArchivePath("sess-arch-1"), `# Archive\n\nFull text: read_artifact ${ref}.\n`);
    const past = new Date(Date.now() - 20 * 60 * 1000);
    utimesSync(join(projectStatePath(cwd, "artifacts"), `${ref.slice(4)}.txt`), past, past);
    const res = await gcProjectArtifacts(cwd);
    expect(res.removed).toEqual([]);
  });

  it("read after delete fails with an explicit unavailable message, not raw ENOENT", async () => {
    const { cwd, store } = await setup();
    const ref = await store.write(`doomed-${Math.random()}`);
    await gcProjectArtifacts(cwd, { orphanTtlMs: 0 });
    await expect(store.read(ref)).rejects.toThrow(/artifact unavailable/);
    await expect(store.read(ref)).rejects.not.toThrow(/ENOENT/);
  });

  it("bounded sweeps truncate honestly and rotation finishes the backlog", async () => {
    const { cwd, store } = await setup();
    const refs: string[] = [];
    for (let i = 0; i < 4; i++) refs.push(await store.write(`batch-orphan-${i}-${Math.random()}`));
    const first = await gcProjectArtifacts(cwd, {
      orphanTtlMs: 0,
      maxArtifacts: 2,
      rotationSeed: 0,
    });
    expect(first.removed.length).toBe(2);
    expect(first.truncated).toBe(true);
    const second = await gcProjectArtifacts(cwd, {
      orphanTtlMs: 0,
      maxArtifacts: 2,
      rotationSeed: 2,
    });
    expect(second.removed.length).toBe(2);
    for (const ref of refs) {
      await expect(store.read(ref)).rejects.toThrow(/artifact unavailable/);
    }
  });
});

describe("sweepArtifactStores (cross-project housekeeping)", () => {
  async function projectWithCwd(tag: string) {
    const cwd = mkdtempSync(join(tmpdir(), `art-hk-${tag}-`));
    const root = projectStatePath(cwd);
    await mkdir(root, { recursive: true });
    writeFileSync(join(root, "cwd"), `${cwd}\n`);
    const store = new ArtifactStore(join(root, "artifacts"));
    await store.init();
    return { cwd, root, store };
  }

  it("sweeps every project with a valid cwd marker and skips unverifiable ones", async () => {
    const a = await projectWithCwd("a");
    const b = await projectWithCwd("b");
    const orphanA = await a.store.write(`orphan-a-${Math.random()}`);
    const keptB = await b.store.write(`kept-b-${Math.random()}`);
    mkdirSync(SESSIONS_DIR, { recursive: true });
    writeFileSync(sessionPath("sess-hk-b"), `${JSON.stringify({ type: "tool_result", artifactRef: keptB })}\n`);
    writeFileSync(join(SESSIONS_DIR, "sess-hk-b.cwd"), b.cwd);
    // A project root without a cwd marker must be skipped whole.
    const stranger = join(projectsStateRoot(), "0123456789abcdef");
    await mkdir(join(stranger, "artifacts"), { recursive: true });
    const past = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(join(a.root, "artifacts", `${orphanA.slice(4)}.txt`), past, past);
    utimesSync(join(b.root, "artifacts", `${keptB.slice(4)}.txt`), past, past);

    const res = await sweepArtifactStores({ now: Date.now() });
    expect(res.projectsScanned).toBeGreaterThanOrEqual(2);
    expect(res.projectsSkipped).toBeGreaterThanOrEqual(1);
    expect(res.errors).toBe(0);
    await expect(a.store.read(orphanA)).rejects.toThrow(/artifact unavailable/);
    expect(typeof (await b.store.read(keptB))).toBe("string");
  });

  it("honours configured retention and never deletes referenced artifacts regardless of age", async () => {
    const a = await projectWithCwd("cfg");
    const referenced = await a.store.write(`cfg-kept-${Math.random()}`);
    const orphan = await a.store.write(`cfg-orphan-${Math.random()}`);
    mkdirSync(SESSIONS_DIR, { recursive: true });
    writeFileSync(sessionPath("sess-hk-cfg"), `${JSON.stringify({ type: "tool_result", artifactRef: referenced })}\n`);
    writeFileSync(join(SESSIONS_DIR, "sess-hk-cfg.cwd"), a.cwd);
    const past = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    for (const ref of [referenced, orphan]) {
      utimesSync(join(a.root, "artifacts", `${ref.slice(4)}.txt`), past, past);
    }
    const config = {
      sessions: { artifactOrphanRetentionMinutes: 60 },
    } as never;
    const res = await sweepArtifactStores({ config, now: Date.now() });
    expect(res.removed).toBeGreaterThanOrEqual(1);
    expect(typeof (await a.store.read(referenced))).toBe("string");
    await expect(a.store.read(orphan)).rejects.toThrow(/artifact unavailable/);
    // A retention window wider than the artifact age protects even orphans.
    const orphan2 = await a.store.write(`cfg-young-${Math.random()}`);
    const wide = {
      sessions: { artifactOrphanRetentionMinutes: 60 * 24 * 365 },
    } as never;
    await sweepArtifactStores({ config: wide, now: Date.now() });
    expect(typeof (await a.store.read(orphan2))).toBe("string");
  });

  it("artifactSweepIntervalMs falls back to 6h and honours config minutes", () => {
    expect(artifactSweepIntervalMs(undefined)).toBe(6 * 60 * 60 * 1000);
    expect(
      artifactSweepIntervalMs({
        sessions: { artifactSweepIntervalMinutes: 30 },
      } as never),
    ).toBe(30 * 60000);
  });
});

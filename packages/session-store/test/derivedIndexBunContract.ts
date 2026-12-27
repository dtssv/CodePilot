import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openSessionIndex } from "../src/derivedIndex.ts";

const dir = process.argv[2];
if (!dir) {
  console.error("sessions dir required");
  process.exit(2);
}

function writeSession(id: string, user: string): void {
  writeFileSync(join(dir, `${id}.jsonl`), `${JSON.stringify({ type: "message", id: "u1", role: "user", content: [{ type: "text", text: user }] })}\n`, "utf-8");
}

const idx = openSessionIndex(dir, "bun:sqlite");
if (!idx) {
  console.error("bun:sqlite index failed to open");
  process.exit(1);
}

writeSession("s1", "alpha needle");
writeFileSync(join(dir, "s1.cwd"), "/work/a", "utf-8");
writeSession("s2", "beta");
writeFileSync(join(dir, "s2.cwd"), "/work/b", "utf-8");
writeSession("s3", "gamma needle");
writeFileSync(join(dir, "s3.cwd"), "/work/a", "utf-8");

const listed = idx
  .list("/work/a")
  .map((s) => s.id)
  .sort();
if (listed.join(",") !== "s1,s3") {
  console.error(`cwd filter failed: ${listed.join(",")}`);
  process.exit(1);
}
const page1 = idx.listPage({ limit: 2 });
const page2 = idx.listPage({ limit: 2, cursor: page1.nextCursor });
if (new Set([...page1.sessions, ...page2.sessions].map((s) => s.id)).size !== 3) {
  console.error("page cursor failed");
  process.exit(1);
}
appendFileSync(join(dir, "s2.jsonl"), `${JSON.stringify({ type: "message", id: "a1", role: "assistant", content: [{ type: "text", text: "ok" }] })}\n`);
if (idx.list().find((s) => s.id === "s2")?.messageCount !== 2) {
  console.error("incremental parse failed");
  process.exit(1);
}
writeSession("s2", "beta rewritten and longer than the first copy");
if (idx.list().find((s) => s.id === "s2")?.title !== "beta rewritten and longer than the first copy") {
  console.error("rewrite reparse failed");
  process.exit(1);
}
idx.close();
rmSync(join(dir, "index.db"), { force: true });
rmSync(join(dir, "index.db-wal"), { force: true });
rmSync(join(dir, "index.db-shm"), { force: true });
const rebuilt = openSessionIndex(dir, "bun:sqlite");
if (!rebuilt || rebuilt.list().length !== 3) {
  console.error("rebuild failed");
  process.exit(1);
}
rebuilt.close();

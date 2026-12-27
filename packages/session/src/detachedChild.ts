import { writeFile, rename } from "node:fs/promises";
import { runDetachedSubagent } from "./detachedRunner.js";

const args = process.argv.slice(2);
if (args[0] === "__subagent") args.shift();
if (args.length !== 2 || args[0] === args[1]) {
  process.stderr.write("usage: detachedChild [__subagent] <specPath> <resultPath>\n");
  process.exit(2);
}
const [specPath, resultPath] = args;
if (!specPath || !resultPath) {
  process.stderr.write("usage: detachedChild <specPath> <resultPath>\n");
  process.exit(2);
}

try {
  process.exit(await runDetachedSubagent(specPath, resultPath));
} catch (err) {
  const result = {
    sessionId: "unknown",
    outcome: "failed",
    conclusion: "",
    error: err instanceof Error ? (err.stack ?? err.message) : String(err),
    finishedAt: Date.now(),
  };
  const tmp = `${resultPath}.tmp`;
  await writeFile(tmp, JSON.stringify(result, null, 2), "utf8").catch(() => undefined);
  await rename(tmp, resultPath).catch(() => undefined);
  process.exit(1);
}

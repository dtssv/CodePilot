#!/usr/bin/env node
/** Writes docs/PEER-ALIGNMENT-EVAL-REPORT.{json,md} from deterministic offline evals. */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { formatOfflineReportMarkdown, runOfflineEvaluations } from "./report.js";

function outputBase(argv: readonly string[]): string {
  const flag = argv.indexOf("--out");
  if (flag >= 0 && argv[flag + 1]) return path.resolve(argv[flag + 1]!);
  return path.resolve(process.cwd(), "../../docs/PEER-ALIGNMENT-EVAL-REPORT");
}

async function main(): Promise<void> {
  const base = outputBase(process.argv.slice(2));
  const report = await runOfflineEvaluations();
  await mkdir(path.dirname(base), { recursive: true });
  await writeFile(`${base}.json`, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(`${base}.md`, formatOfflineReportMarkdown(report), "utf8");
  console.log(`offline eval report written: ${base}.json / ${base}.md`);
}

await main();

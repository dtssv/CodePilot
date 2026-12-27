#!/usr/bin/env node
// Official MCP client conformance. Requires @modelcontextprotocol/conformance
// on PATH or in MCP_CONFORMANCE_ROOT. Scores --suite all for the two revisions
// the client implements.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const harness = join(root, "packages/mcp/scripts/conformance-client.mjs");
const candidates = [
  process.env.MCP_CONFORMANCE_BIN,
  process.env.MCP_CONFORMANCE_ROOT
    ? join(process.env.MCP_CONFORMANCE_ROOT, "node_modules/.bin/conformance")
    : undefined,
  join(root, "node_modules/.bin/conformance"),
  "/tmp/mcp-conformance/node_modules/.bin/conformance",
].filter(Boolean);

const bin = candidates.find((p) => existsSync(p));
if (!bin) {
  console.error("official MCP conformance runner is not installed");
  process.exit(2);
}

const specs = ["2025-11-25", "2026-07-28"];
let failed = 0;
for (const spec of specs) {
  const result = spawnSync(
    bin,
    ["client", "--command", `node ${harness}`, "--requirements", spec],
    { stdio: "inherit", cwd: root, env: process.env },
  );
  if (result.status !== 0) failed += 1;
}
process.exit(failed === 0 ? 0 : 1);

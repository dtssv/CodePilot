#!/usr/bin/env node
// Packaged-binary plugin worker positive/negative smoke. The unit suites prove
// the admission-audit mechanism in-process; this probe proves the whole chain
// inside the compiled artifact: plugin discovery → content-hash trust gate →
// embedded worker spawn (`with { type: "file" }` extraction) → runtime module
// load inside the worker → durable extension_audit rows in the session JSONL.
//
// Legs:
//   positive — trusted fixture plugin must produce `registration`/`ok`;
//   negative — same plugin untrusted must produce no registration row,
//              proving the positive leg is not vacuous.
// Both runs are keyless by construction: session construction (and therefore
// plugin loading) precedes provider contact, so the run's later auth failure
// is expected and irrelevant.
//
// Usage: node scripts/smoke-plugin-worker.mjs <path-to-packaged-binary>
// Requires packages/plugins/dist (trust seeding rides the real hash
// implementation — never a reimplementation that could drift).

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const binaryArg = process.argv[2];
if (!binaryArg) {
  console.error("usage: node scripts/smoke-plugin-worker.mjs <path-to-packaged-binary>");
  process.exit(2);
}
// Resolve to an absolute path up front: the probe spawns the binary with a
// scratch cwd, where a relative path would no longer resolve.
import { resolve } from "node:path";
import { existsSync } from "node:fs";
const binary = resolve(binaryArg);
if (!existsSync(binary)) {
  console.error(`packaged binary not found: ${binary}`);
  process.exit(2);
}

const RUNTIME_MODULE = `export default {
  name: "smokeprobe-runtime",
  create() {
    return { name: "smokeprobe-runtime", async prompt() { return { events: [], hadToolCalls: false, finalText: "ok" }; }, cancel() {}, state() { return "idle"; } };
  },
};
`;
const MANIFEST = {
  name: "smokeprobe",
  description: "packaged-worker probe",
  version: "1.0.0",
  permissions: ["runtime"],
  runtime: "./rt.mjs",
};

function layout() {
  const base = mkdtempSync(join(tmpdir(), "cp-smokeprobe-"));
  const home = join(base, "home");
  const proj = join(base, "proj");
  const pluginDir = join(home, ".codepilot", "plugins", "smokeprobe");
  mkdirSync(pluginDir, { recursive: true });
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify(MANIFEST), "utf-8");
  writeFileSync(join(pluginDir, "rt.mjs"), RUNTIME_MODULE, "utf-8");
  return { base, home, proj, pluginDir };
}

async function seedTrust(home, pluginDir) {
  // A bare absolute path is not a valid ESM specifier on Windows (drive letter
  // parses as a URL scheme); import() takes a file:// URL on every platform.
  const { pluginContentHash, PluginTrustStore } = await import(
    pathToFileURL(join(root, "packages", "plugins", "dist", "plugins-trust.js")).href
  );
  const manifest = JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf-8"));
  const store = new PluginTrustStore(join(home, ".codepilot", "plugins", ".trust.json"));
  await store.record("smokeprobe", pluginContentHash(manifest, pluginDir));
}

function runBinary(home, proj) {
  try {
    execFileSync(binary, ["run", "hi"], {
      cwd: proj,
      // Unix strips everything (the version smoke owns runtime-independence
      // proof; this probe owns the plugin chain). Native Windows needs
      // SYSTEMROOT and a real PATH or the process cannot start at all —
      // USERPROFILE is how a Windows process locates home.
      env:
        process.platform === "win32"
          ? {
              SYSTEMROOT: process.env.SYSTEMROOT ?? "C:\\Windows",
              USERPROFILE: home,
              HOME: home,
              PATH: process.env.PATH ?? "",
            }
          : { HOME: home, PATH: "/usr/bin:/bin" },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120000,
    });
  } catch {
    // Non-zero exit is expected: there is no API key, so the turn itself
    // fails after session construction. The audit rows are already durable.
  }
}

/** Transcript files under the sessions root, in either layout: flat legacy
 * files in the root plus date-tiered `YYYY/MM/DD/<id>.jsonl` files. */
function sessionFiles(home) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".jsonl")) out.push(full);
    }
  };
  walk(join(home, ".codepilot", "sessions"));
  return out;
}

function auditRows(home) {
  const rows = [];
  for (const file of sessionFiles(home)) {
    for (const line of readFileSync(file, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row.type === "extension_audit") rows.push(row);
      } catch {
        // tolerate partial lines — the probe asserts on presence, not absence of corruption
      }
    }
  }
  return rows;
}

const failures = [];

// Positive leg: trusted plugin must be admitted through the embedded worker.
{
  const { base, home, proj, pluginDir } = layout();
  try {
    await seedTrust(home, pluginDir);
    runBinary(home, proj);
    const rows = auditRows(home);
    const admission = rows.find(
      (r) => r.kind === "registration" && r.subject === "smokeprobe" && r.outcome === "ok",
    );
    if (!admission) {
      const sessionExists = rows.length > 0 || sessionFiles(home).length > 0;
      failures.push(
        sessionExists
          ? `positive leg: session exists but no registration/ok audit row for smokeprobe — the packaged binary did not ` +
            `admit a trusted runtime plugin (rows seen: ${rows.map((r) => `${r.kind}/${r.subject}/${r.outcome}`).join(", ") || "none"})`
          : "positive leg: no session JSONL at all — the binary never constructed a session (packaging or spawn failure, not a plugin-chain failure)",
      );
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

// Negative leg: same plugin without a trust record must not be admitted —
// otherwise the positive leg proves nothing.
{
  const { base, home, proj } = layout();
  try {
    runBinary(home, proj);
    const rows = auditRows(home);
    const admission = rows.find(
      (r) => r.kind === "registration" && r.subject === "smokeprobe" && r.outcome === "ok",
    );
    if (admission) {
      failures.push(
        "negative leg: untrusted plugin was admitted — either the trust gate is broken or the probe cannot discriminate",
      );
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

if (failures.length > 0) {
  console.error("plugin worker smoke FAILED:");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("plugin worker smoke ok: trusted plugin admitted through embedded worker; untrusted plugin refused");

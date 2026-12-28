// Empty-project install of the packed SDK: approve, deny, abort, and resume
// must work without the monorepo on NODE_PATH.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

/** Remove a temp tree, clearing read-only git object files on Windows first. */
function removeTempTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
    return;
  } catch {
    /* fall through */
  }
  const clear = (p: string): void => {
    let st: ReturnType<typeof lstatSync> | undefined;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      try {
        chmodSync(p, 0o700);
      } catch {
        /* ignore */
      }
      let entries: string[] = [];
      try {
        entries = readdirSync(p);
      } catch {
        /* ignore */
      }
      for (const e of entries) clear(join(p, e));
    } else {
      try {
        chmodSync(p, 0o600);
      } catch {
        /* ignore */
      }
    }
  };
  clear(path);
  rmSync(path, { recursive: true, force: true });
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) removeTempTree(d);
});

function packSdk(): string {
  const out = mkdtempSync(join(tmpdir(), "cp-sdk-pack-out-"));
  dirs.push(out);
  const packed = spawnSync(process.execPath, [join(repoRoot, "scripts/package/sdk.mjs")], {
    cwd: repoRoot,
    encoding: "utf8",
    env: { ...process.env, CODEPILOT_SDK_PACK_DIR: out },
  });
  if (packed.status !== 0) {
    throw new Error(packed.stderr || packed.stdout || "sdk pack failed");
  }
  const tgz = readdirSync(out).find((n) => n.endsWith(".tgz"));
  if (!tgz) throw new Error(`no tarball in ${out}: ${packed.stdout}`);
  return join(out, tgz);
}

describe("published SDK empty-project install", () => {
  it("installs the packed tarball and runs approve, deny, abort, and resume", () => {
    const tarball = packSdk();
    const project = mkdtempSync(join(tmpdir(), "cp-sdk-empty-"));
    dirs.push(project);
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "sdk-consumer", private: true, type: "module" }));
    // Windows exposes npm only as a .cmd shim, which spawn cannot execute
    // without a shell; invoke npm's JS entry point through node instead.
    const npmCli = join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    const install =
      process.platform === "win32" && existsSync(npmCli)
        ? spawnSync(process.execPath, [npmCli, "install", tarball, "--ignore-scripts"], {
            cwd: project,
            encoding: "utf8",
          })
        : spawnSync("npm", ["install", tarball, "--ignore-scripts"], {
            cwd: project,
            encoding: "utf8",
            shell: process.platform === "win32",
          });
    expect(install.status, install.stderr || install.stdout || (install.error ? String(install.error) : "")).toBe(0);
    expect(existsSync(join(project, "node_modules", "@codepilot", "sdk", "dist", "index.js"))).toBe(true);

    const home = mkdtempSync(join(tmpdir(), "cp-sdk-home-"));
    dirs.push(home);
    mkdirSync(join(home, ".codepilot"), { recursive: true });
    const work = join(project, "work");
    mkdirSync(work);

    const smoke = join(project, "smoke.mjs");
    writeFileSync(
      smoke,
      `
import { createServer } from "node:http";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Agent } from "@codepilot/sdk";

const work = ${JSON.stringify(work)};
const replay = join(work, "replay.jsonl");

function transcript(turns) {
  return turns.map((t, i) => {
    const content = [];
    if (t.text) content.push({ type: "text", text: t.text });
    for (const tc of t.toolCalls ?? []) content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.input });
    return JSON.stringify({ type: "message", id: "m" + (i + 1), role: "assistant", content });
  }).join("\\n") + "\\n";
}

writeFileSync(replay, transcript([
  { toolCalls: [{ id: "w1", name: "write_file", input: { path: join(work, "approved.txt"), content: "yes" } }] },
  { text: "approved" },
]));
const approved = await Agent.create({
  cwd: work,
  replay,
  permissionMode: "ask",
  noConfigFiles: true,
  config: { sandbox: { mode: "off" } },
  onPermissionRequest: async () => "allow",
});
await approved.prompt("write approved");
await approved.dispose();
if (!existsSync(join(work, "approved.txt"))) throw new Error("approve did not write");

writeFileSync(replay, transcript([
  { toolCalls: [{ id: "w2", name: "write_file", input: { path: join(work, "denied.txt"), content: "no" } }] },
  { text: "denied" },
]));
const denied = await Agent.create({
  cwd: work,
  replay,
  permissionMode: "ask",
  noConfigFiles: true,
  config: { sandbox: { mode: "off" } },
  onPermissionRequest: async () => "deny",
});
await denied.prompt("write denied");
await denied.dispose();
if (existsSync(join(work, "denied.txt"))) throw new Error("deny still wrote");

let release;
const hung = new Promise((r) => { release = r; });
const server = createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {
    hung.then(() => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"id":"f","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"late"},"finish_reason":"stop"}]}\\n\\ndata: [DONE]\\n\\n');
    });
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const ac = new AbortController();
const aborting = Agent.create({
  cwd: work,
  permissionMode: "yolo",
  noConfigFiles: true,
  signal: ac.signal,
  config: {
    provider: "openai",
    baseURL: "http://127.0.0.1:" + port + "/v1",
    apiKey: "x",
    model: "gpt-4o",
    sandbox: { mode: "off" },
    turnRetries: 0,
  },
});
const agent = await aborting;
const pending = agent.prompt("hang");
await new Promise((r) => setTimeout(r, 200));
ac.abort();
agent.cancel();
release();
await pending.catch(() => undefined);
await agent.dispose();
server.close();

const resumeId = "published-resume";
const sessions = join(process.env.HOME, ".codepilot", "sessions");
mkdirSync(sessions, { recursive: true });
writeFileSync(join(sessions, resumeId + ".jsonl"), [
  JSON.stringify({ type: "message", id: "u1", role: "user", content: [{ type: "text", text: "do the thing" }] }),
  JSON.stringify({ type: "status", status: "running", claim: { executionId: "exec_pub", turn: 1, model: "gpt-4o", fingerprint: "fp", startedAt: Date.now() - 1000, lastSeq: 1, phase: "sampling" } }),
].join("\\n") + "\\n");
writeFileSync(replay, transcript([{ text: "continued after interrupt" }]));
const resumed = await Agent.create({
  cwd: work,
  sessionId: resumeId,
  replay,
  permissionMode: "yolo",
  noConfigFiles: true,
  config: { sandbox: { mode: "off" }, resumeInterruptedTurns: false },
});
if (!resumed.canResumeInterrupted()) throw new Error("resume was not offered");
const outcome = await resumed.resumeInterrupted();
if (outcome !== "started" && outcome !== "queued") throw new Error("resume outcome " + outcome);
await resumed.dispose();
console.log("ok");
`,
    );

    const run = spawnSync(process.execPath, [smoke], {
      cwd: project,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CODEPILOT_HOME: home,
        ANTHROPIC_API_KEY: "",
        OPENAI_API_KEY: "",
      },
    });
    expect(run.status, run.stderr || run.stdout).toBe(0);
    expect(run.stdout).toContain("ok");
    expect(readFileSync(join(work, "approved.txt"), "utf8")).toBe("yes");
  }, 600_000);
});

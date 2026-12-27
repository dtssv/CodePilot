// cmdRepl piped-stdin integration through a real child process: piping lines
// into the REPL is a supported automation surface (`printf '/help\n' | codepilot`),
// and the assertions that matter (slash dispatch, /exit termination) only hold
// in a real process — vitest forks virtualize stdin in ways that lose lines.

import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const cliReplSource = fileURLToPath(new URL("../src/cli/cliRepl.ts", import.meta.url));
const require = createRequire(import.meta.url);
const tsxCli = join(dirname(require.resolve("tsx/package.json")), "dist", "cli.mjs");

function replHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "cp-repl-pipe-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".codepilot"), { recursive: true });
  writeFileSync(
    join(dir, ".codepilot", "config.json"),
    JSON.stringify({
      provider: "openai",
      baseURL: "http://127.0.0.1:1/x",
      apiKey: "x",
      model: "m",
      sandbox: { mode: "off" },
    }),
  );
  return dir;
}

function runPipedRepl(input: string, home: string): { status: number | null; stderr: string } {
  const driver = `import(${JSON.stringify(`file://${cliReplSource}`)}).then(async (m) => {
    process.exitCode = await m.cmdRepl([], { local: true, cwd: ${JSON.stringify(home)} });
  })`;
  const r = spawnSync(process.execPath, [tsxCli, "--conditions=source", "--input-type=module", "-e", driver], {
    input,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CODEPILOT_HOME: home,
    },
    timeout: 25_000,
    encoding: "utf8",
  });
  return { status: r.status, stderr: String(r.stderr) };
}

describe("cmdRepl piped stdin (real child process)", () => {
  it("/help output survives piping and /exit terminates with exit 0", () => {
    const home = replHome();
    const r = runPipedRepl("/help\n/exit\n", home);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("/mode");
  });

  it("/mode with an invalid value prints usage rather than failing the session", () => {
    const home = replHome();
    const r = runPipedRepl("/mode bogus\n/exit\n", home);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("usage: /mode");
  });

  it("an unknown slash command prints the unknown-command note", () => {
    const home = replHome();
    const r = runPipedRepl("/boguscmd\n/exit\n", home);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("Unknown command");
  });
});

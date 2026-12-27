// CLI validation-arm exit codes: the contract shell scripts and CI depend
// on — misuse must exit 2 with a stderr note, never silently proceed or
// crash with an unhandled rejection.

import { afterEach, describe, expect, it } from "vitest";

import { cmdGoal, cmdRun } from "../src/cli/cliRunOneshot.js";
import { cmdServeWeb } from "../src/cli/serve.js";
import { cmdConfig } from "../src/cli/config.js";

const originalErr = process.stderr.write.bind(process.stderr);
let captured: string[];

function captureStderr() {
  captured = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    captured.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
}

afterEach(() => {
  process.stderr.write = originalErr;
});

describe("cmdRun validation arms", () => {
  it("missing task exits 2 with a stderr note", async () => {
    captureStderr();
    expect(await cmdRun([], {})).toBe(2);
    expect(captured.join("")).toContain("missing <task>");
  });

  it("whitespace-only task is still missing", async () => {
    captureStderr();
    expect(await cmdRun(["   "], {})).toBe(2);
  });
});

describe("cmdGoal validation arms", () => {
  it("missing objective exits 2 with a stderr note", async () => {
    captureStderr();
    expect(await cmdGoal([], {})).toBe(2);
    expect(captured.join("")).toContain("missing <objective>");
  });
});

describe("cmdServeWeb validation arms", () => {
  it("non-numeric port exits 2 rather than throwing in the server layer", async () => {
    captureStderr();
    expect(await cmdServeWeb({ port: "abc" })).toBe(2);
    expect(captured.join("")).toContain("invalid --port");
  });

  it("--no-auth with a non-loopback host is refused, not warned", async () => {
    captureStderr();
    expect(await cmdServeWeb({ "no-auth": true, host: "0.0.0.0" })).toBe(2);
    expect(captured.join("")).toContain("refusing --no-auth");
  });

  it("--no-auth with loopback host passes the refusal gate", async () => {
    captureStderr();
    // Loopback + no-auth is legitimate; the command proceeds past validation
    // into server startup. We cannot let it bind forever in a test, so we only
    // assert the refusal did NOT fire by checking stderr stays clean of it.
    const probe = cmdServeWeb({
      "no-auth": true,
      host: "127.0.0.1",
      port: "0",
    });
    probe.then(
      () => undefined,
      () => undefined,
    );
    await new Promise((r) => setTimeout(r, 300));
    expect(captured.join("")).not.toContain("refusing --no-auth");
    process.emit("SIGTERM");
    await Promise.race([probe, new Promise((r) => setTimeout(r, 2000))]);
  });

  it("--web-root pointing at a directory without index.html exits 2", async () => {
    captureStderr();
    expect(await cmdServeWeb({ "web-root": "/tmp" })).toBe(2);
    expect(captured.join("")).toContain("no index.html");
  });

  it("--socket combined with --port/--host is a usage error, not a dual bind", async () => {
    captureStderr();
    expect(await cmdServeWeb({ socket: "/tmp/x.sock", port: "18765" })).toBe(2);
    expect(captured.join("")).toContain("cannot be combined");
    captureStderr();
    expect(await cmdServeWeb({ socket: "/tmp/x.sock", host: "127.0.0.1" })).toBe(2);
    expect(captured.join("")).toContain("cannot be combined");
  });

  it("--socket with a relative path is a usage error", async () => {
    captureStderr();
    expect(await cmdServeWeb({ socket: "relative.sock" })).toBe(2);
    expect(captured.join("")).toContain("must be absolute");
  });
});

describe("cmdConfig validation arms", () => {
  it("unknown subcommand exits 2 with usage on stderr", async () => {
    captureStderr();
    expect(await cmdConfig(["bogus"], {})).toBe(2);
    expect(captured.join("")).toContain("unknown config subcommand");
  });

  it("unknown schema target exits 2 naming the valid targets", async () => {
    captureStderr();
    expect(await cmdConfig(["schema", "bogus"], {})).toBe(2);
    expect(captured.join("")).toContain("unknown schema target");
  });

  it("add without id exits 2 with usage", async () => {
    captureStderr();
    expect(await cmdConfig(["add"], {})).toBe(2);
    expect(captured.join("")).toContain("usage: codepilot config add");
  });

  it("use with unknown provider exits 2 rather than writing a broken config", async () => {
    captureStderr();
    expect(await cmdConfig(["use", "no-such-provider"], {})).toBe(2);
    expect(captured.join("")).toContain("unknown provider");
  });
});

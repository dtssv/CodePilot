import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SESSIONS_DIR } from "@codepilot/core";
import { cmdExport } from "../src/cli/update.js";

describe("codepilot export --format invocations", () => {
  const id = `cli_export_invocations_${Date.now()}`;
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const suffix of ["jsonl", "title", "cwd", "state", "history.md"]) {
      const path = join(SESSIONS_DIR, `${id}.${suffix}`);
      if (existsSync(path)) rmSync(path, { force: true });
    }
  });

  it("prints the derived canonical invocation ledger as JSONL", async () => {
    dir = mkdtempSync(join(tmpdir(), "cp-cli-export-"));
    // HOME is a fresh temp dir under test isolation — the sessions directory
    // does not exist until something creates it.
    mkdirSync(SESSIONS_DIR, { recursive: true });
    writeFileSync(
      join(SESSIONS_DIR, `${id}.jsonl`),
      `${[
        {
          type: "tool_call",
          id: "call_read",
          name: "read_file",
          input: { path: "secret.txt" },
        },
        { type: "tool_started", toolCallId: "call_read", name: "read_file" },
        {
          type: "tool_result",
          toolCallId: "call_read",
          name: "read_file",
          content: "ok",
          isError: false,
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n")}\n`,
      "utf-8",
    );

    const chunks: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await cmdExport([id], { format: "invocations" })).toBe(0);
    } finally {
      process.stdout.write = originalWrite;
    }

    const lines = chunks.join("").trim().split("\n").filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      invocationId: "call_read",
      name: "read_file",
      outcome: "ok",
      recordKind: "legacy",
    });
    expect(chunks.join("")).not.toContain("secret.txt");
  });
});

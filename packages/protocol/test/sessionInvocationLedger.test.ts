import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SESSIONS_DIR } from "@codepilot/core";
import { handleSessionInvocationLedger } from "../src/server/handlers/session.js";
import type { ServerContext } from "../src/server/context.js";

describe("session/introspection/invocationLedger cold sessions", () => {
  const id = `cold_invocation_${Date.now()}`;

  afterEach(() => {
    for (const suffix of ["jsonl", "title", "cwd", "state", "history.md"]) {
      const path = join(SESSIONS_DIR, `${id}.${suffix}`);
      if (existsSync(path)) rmSync(path, { force: true });
    }
  });

  it("rebuilds the ledger from JSONL without requiring a live session", async () => {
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
    const ctx = {
      initialized: true,
      sessions: new Map(),
    } as unknown as ServerContext;
    const res = await handleSessionInvocationLedger(ctx, { sessionId: id });
    expect(res.entries).toHaveLength(1);
    expect(res.entries[0]).toMatchObject({
      invocationId: "call_read",
      name: "read_file",
      outcome: "ok",
      recordKind: "legacy",
    });
    expect(JSON.stringify(res.entries)).not.toContain("secret.txt");
  });
});

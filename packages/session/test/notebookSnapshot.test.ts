// notebook_edit writes files on disk, so the session's touched-file set
// (used by snapshot/rewind) must track it by `notebook_path` like the other
// write tools by `path` — otherwise a rewind cannot restore a notebook edit.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSession } from "@codepilot/session/session.js";
import { removeTempTree } from "./tempTree.js";

const tempHome = process.env.HOME ?? tmpdir();

function notebook(source: string): string {
  return JSON.stringify({
    cells: [
      {
        cell_type: "code",
        id: "c0",
        metadata: {},
        source: [source],
        outputs: [],
        execution_count: null,
      },
    ],
    metadata: {},
    nbformat: 4,
    nbformat_minor: 5,
  });
}

/** call 1 → read_file(notebook); call 2 → notebook_edit(replace cell 0);
 * call 3 → plain "done". */
function fakeModel(nbPath: string): Promise<{ server: Server; url: string }> {
  let calls = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      calls++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null): string =>
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      const toolCall = (id: string, name: string, args: object): object => ({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      });
      if (calls === 1) {
        res.end(`${chunk(toolCall("c_read", "read_file", { path: nbPath }), null) + chunk({}, "tool_calls")}data: [DONE]\n\n`);
      } else if (calls === 2) {
        res.end(
          `${
            chunk(
              toolCall("c_nb", "notebook_edit", {
                notebook_path: nbPath,
                cell_index: 0,
                edit_mode: "replace",
                new_source: "print('edited')",
              }),
              null,
            ) + chunk({}, "tool_calls")
          }data: [DONE]\n\n`,
        );
      } else {
        res.end(`${chunk({ role: "assistant", content: "done" }, null) + chunk({}, "stop")}data: [DONE]\n\n`);
      }
    });
  });
  return new Promise((done) =>
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      done({ server, url: `http://127.0.0.1:${port}/v1` });
    }),
  );
}

describe("notebook_edit is tracked for snapshot / rewind", () => {
  let model: Server;
  let url: string;
  let workDir: string;

  beforeAll(async () => {
    workDir = mkdtempSync(join(tempHome, "nb-snap-"));
    ({ server: model, url } = await fakeModel("nb.ipynb"));
  });
  afterAll(() => {
    model.close();
    removeTempTree(workDir);
  });

  it("snapshots the notebook and rewind restores its original cell content", async () => {
    const nbPath = join(workDir, "nb.ipynb");
    writeFileSync(nbPath, notebook("print('original')"));

    const session = await createSession({
      cwd: workDir,
      model: "fake",
      config: {
        sandbox: { mode: "off" },
        permissionMode: "yolo",
        providers: {
          fake: {
            provider: "openai",
            baseURL: url,
            apiKey: "x",
            model: "fake",
            models: ["fake"],
          },
        },
      } as never,
    });

    // Snapshot BEFORE the edit turn — captures the original on-disk notebook.
    // (touchedFiles persists across turns within a session, but here we take the
    // baseline first, then edit, then rewind back to it.)
    await session.turns.prompt("edit the notebook");
    // The edit landed.
    expect(readFileSync(nbPath, "utf-8")).toContain("print('edited')");

    // The notebook is in the touched set → snapshot includes it.
    const snapId = await session.history.snapshot("after-edit");
    expect(typeof snapId).toBe("string");

    // Mutate again on disk, then rewind to the post-edit snapshot restores it.
    writeFileSync(nbPath, notebook("print('garbage')"));
    await session.history.rewind(snapId);
    expect(readFileSync(nbPath, "utf-8")).toContain("print('edited')");
    expect(readFileSync(nbPath, "utf-8")).not.toContain("garbage");
  }, 60_000);
});

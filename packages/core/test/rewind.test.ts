// /rewind: go back to before a user prompt — the conversation (model view and
// displayed history) and, by default, the files those turns changed. The log
// stays append-only; a `rewind` event marks the hidden span.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSession, getSessionsDir } from "@codepilot/session/session.js";
import { sessionPath } from "@codepilot/session-store/paths.js";
import { liveTranscript, visibleHistory } from "@codepilot/context/compaction.js";
import type { Event } from "../src/types.js";

/** Each prompt: one write_file of `f<N>.txt` (N = 1 + prompts already answered), then "done". */
function fakeModel(): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const messages = (JSON.parse(body) as { messages: { role: string; content: unknown }[] }).messages;
      const firstText = (c: unknown) => (typeof c === "string" ? c : Array.isArray(c) ? ((c[0] as { text?: string })?.text ?? "") : "");
      const isPrompt = (m: { role: string; content: unknown }) => m.role === "user" && ["first", "second", "only"].includes(firstText(m.content));
      const lastPrompt = messages.findLastIndex(isPrompt);
      const lastTool = messages.findLastIndex((m) => m.role === "tool");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      if (lastPrompt > lastTool) {
        const n = messages.filter(isPrompt).length;
        const tc = {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `c${n}`,
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({
                  path: `f${n}.txt`,
                  content: `${n}\n`,
                }),
              },
            },
          ],
        };
        res.end(`${chunk(tc, null) + chunk({}, "tool_calls")}data: [DONE]\n\n`);
      } else {
        res.end(`${chunk({ role: "assistant", content: "done" }, null) + chunk({}, "stop")}data: [DONE]\n\n`);
      }
    });
  });
  return new Promise((done) =>
    server.listen(0, "127.0.0.1", () =>
      done({
        server,
        url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      }),
    ),
  );
}

const userTexts = (events: Event[]) =>
  events
    .filter((e): e is Extract<Event, { type: "message" }> => e.type === "message" && e.role === "user")
    .map((e) => e.content.map((b) => (b.type === "text" ? b.text : "")).join(""));

describe("rewindConversation", () => {
  let model: Server;
  let url: string;
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(process.env.HOME ?? tmpdir(), "rewind-"));
    ({ server: model, url } = await fakeModel());
  });
  afterAll(() => {
    model.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("drops the turns and reverts their files; survives a reload", async () => {
    const sessionId = `rewind-${Math.random().toString(36).slice(2, 8)}`;
    const config = {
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
    } as never;
    const s = await createSession({
      cwd: dir,
      sessionId,
      model: "fake",
      config,
    });
    await s.turns.prompt("first");
    await s.turns.prompt("second");
    expect(existsSync(join(dir, "f1.txt")) && existsSync(join(dir, "f2.txt"))).toBe(true);
    expect((await s.history.rewindTargets()).map((t) => t.text)).toEqual(["first", "second"]);

    const r = await s.history.rewindConversation();
    expect(r).toMatchObject({ text: "second", turns: 1, deleted: ["f2.txt"] });
    expect(existsSync(join(dir, "f2.txt"))).toBe(false);
    expect(readFileSync(join(dir, "f1.txt"), "utf-8")).toBe("1\n");
    expect(userTexts(s.history.getEvents())).toEqual(["first"]);
    expect(userTexts(s.history.getHistory())).toEqual(["first"]);
    // Nothing deleted from the log.
    const raw = readFileSync(sessionPath(sessionId), "utf-8");
    expect(raw).toContain('"second"');
    expect(raw).toContain('"type":"rewind"');

    const reloaded = await createSession({
      cwd: dir,
      sessionId,
      model: "fake",
      config,
    });
    expect(reloaded.history.redoDepth()).toBe(1);
    expect(userTexts(reloaded.history.getEvents())).toEqual(["first"]);
    expect((await reloaded.history.rewindTargets()).map((t) => t.text)).toEqual(["first"]);

    const first = (await reloaded.history.rewindTargets())[0]!.messageId;
    const r2 = await reloaded.history.rewindConversation(first);
    expect(r2.deleted).toEqual(["f1.txt"]);
    expect(existsSync(join(dir, "f1.txt"))).toBe(false);
    expect(reloaded.history.getEvents().some((e) => e.type === "message")).toBe(false);
    const rewinds = readFileSync(sessionPath(sessionId), "utf-8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { type?: string; treeParent?: string | null })
      .filter((e) => e.type === "rewind");
    expect(rewinds.at(-1)?.treeParent).toBeNull();
  }, 30_000);

  it("branches new prompts from the rewind marker while retaining the abandoned branch", async () => {
    const d = mkdtempSync(join(process.env.HOME ?? tmpdir(), "rewind-branch-"));
    const { server, url: u } = await fakeModel();
    try {
      const s = await createSession({
        cwd: d,
        model: "fake",
        config: {
          sandbox: { mode: "off" },
          permissionMode: "yolo",
          providers: {
            fake: {
              provider: "openai",
              baseURL: u,
              apiKey: "x",
              model: "fake",
              models: ["fake"],
            },
          },
        } as never,
      });
      await s.turns.prompt("first");
      await s.turns.prompt("second");
      const target = (await s.history.rewindTargets())[1]!;
      const before = await s.history.getBranchTree();
      const targetNode = [...before.nodes.values()].find((n) => n.event.type === "message" && n.event.id === target.messageId);
      expect(targetNode).toBeDefined();
      const expectedTreeParent = targetNode!.parentId ?? null;

      await s.history.rewindConversation(target.messageId, { files: false });
      const after = await s.history.getBranchTree();
      const markerNode = [...after.nodes.values()].find((n) => n.event.type === "rewind" && n.event.toMessageId === target.messageId);
      expect(markerNode).toBeDefined();
      expect(markerNode!.event.treeParent ?? null).toBe(expectedTreeParent);
      expect(s.history.getLeafNodeId()).toBe(markerNode!.id);
      expect(after.nodes.has(targetNode!.id)).toBe(true);

      await s.turns.prompt("second");
      const finalTree = await s.history.getBranchTree();
      const secondPrompts = [...finalTree.nodes.values()].filter(
        (n) => n.event.type === "message" && n.event.role === "user" && n.event.content.some((b) => b.type === "text" && b.text === "second"),
      );
      expect(secondPrompts).toHaveLength(2);
      const replacement = secondPrompts.find((n) => n.id !== targetNode!.id);
      expect(replacement?.parentId).toBe(markerNode!.id);
      expect(targetNode!.parentId).not.toBe(markerNode!.id);

      const rows = readFileSync(sessionPath(s.id), "utf-8")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Event);
      const markerRow = rows.find((e) => e.type === "rewind" && e.nodeId === markerNode!.id);
      const replacementRow = rows.find((e) => e.type === "message" && e.nodeId === replacement!.event.nodeId);
      expect(markerRow?.parentId).toBeDefined();
      expect(replacementRow?.parentId).toBe(markerRow?.parentId);
    } finally {
      server.close();
      rmSync(d, { recursive: true, force: true });
    }
  }, 30_000);

  it("rewinds a legacy linear log by referencing its deterministic legacy node ids", async () => {
    const d = mkdtempSync(join(process.env.HOME ?? tmpdir(), "rewind-legacy-"));
    const { server, url: u } = await fakeModel();
    const sessionId = `rewind-legacy-${Math.random().toString(36).slice(2, 8)}`;
    try {
      mkdirSync(getSessionsDir(), { recursive: true });
      const legacyEvents = [
        {
          type: "message",
          id: "u1",
          role: "user",
          content: [{ type: "text", text: "first" }],
        },
        {
          type: "message",
          id: "u2",
          role: "user",
          content: [{ type: "text", text: "second" }],
        },
      ];
      writeFileSync(sessionPath(sessionId), `${legacyEvents.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf-8");
      const s = await createSession({
        cwd: d,
        sessionId,
        model: "fake",
        config: {
          sandbox: { mode: "off" },
          permissionMode: "yolo",
          providers: {
            fake: {
              provider: "openai",
              baseURL: u,
              apiKey: "x",
              model: "fake",
              models: ["fake"],
            },
          },
        } as never,
      });
      expect((await s.history.rewindTargets()).map((t) => t.text)).toEqual(["first", "second"]);
      await s.history.rewindConversation("u2", { files: false });
      const marker = [...(await s.history.getBranchTree()).nodes.values()].find((n) => n.event.type === "rewind");
      expect(marker?.event.treeParent).toBe("legacy:0");
      expect(userTexts(s.history.getEvents())).toEqual(["first"]);
      const reloaded = await createSession({
        cwd: d,
        sessionId,
        model: "fake",
        config: {
          sandbox: { mode: "off" },
          permissionMode: "yolo",
          providers: {
            fake: {
              provider: "openai",
              baseURL: u,
              apiKey: "x",
              model: "fake",
              models: ["fake"],
            },
          },
        } as never,
      });
      expect(userTexts(reloaded.history.getEvents())).toEqual(["first"]);
    } finally {
      server.close();
      rmSync(d, { recursive: true, force: true });
    }
  }, 30_000);

  it("keeps branch navigation durable after later prompts and reloads", async () => {
    const d = mkdtempSync(join(process.env.HOME ?? tmpdir(), "branch-nav-"));
    const { server, url: u } = await fakeModel();
    try {
      const s = await createSession({
        cwd: d,
        model: "fake",
        config: {
          sandbox: { mode: "off" },
          permissionMode: "yolo",
          providers: {
            fake: {
              provider: "openai",
              baseURL: u,
              apiKey: "x",
              model: "fake",
              models: ["fake"],
            },
          },
        } as never,
      });
      await s.turns.prompt("first");
      await s.turns.prompt("second");
      const target = (await s.history.rewindTargets())[1]!;
      const targetNode = [...(await s.history.getBranchTree()).nodes.values()].find((n) => n.event.type === "message" && n.event.id === target.messageId);
      expect(targetNode?.parentId).toBeDefined();
      const destination = targetNode!.parentId!;

      await s.history.branchFrom(destination);
      const branchNode = [...(await s.history.getBranchTree()).nodes.values()].find((n) => n.event.type === "branch" && n.event.toNodeId === destination);
      expect(branchNode).toBeDefined();
      expect(branchNode!.event.treeParent).toBe(destination);
      expect(userTexts(s.history.getEvents())).toEqual(["first"]);

      await s.turns.prompt("second");
      const reloaded = await createSession({
        cwd: d,
        sessionId: s.id,
        model: "fake",
        config: {
          sandbox: { mode: "off" },
          permissionMode: "yolo",
          providers: {
            fake: {
              provider: "openai",
              baseURL: u,
              apiKey: "x",
              model: "fake",
              models: ["fake"],
            },
          },
        } as never,
      });
      expect(userTexts(reloaded.history.getEvents())).toEqual(["first", "second"]);
      const tree = await reloaded.history.getBranchTree();
      const replacement = [...tree.nodes.values()].find(
        (n) =>
          n.id !== targetNode!.id &&
          n.event.type === "message" &&
          n.event.role === "user" &&
          n.event.content.some((b) => b.type === "text" && b.text === "second"),
      );
      expect(replacement).toBeDefined();
      let cursor = replacement?.parentId;
      const ancestors = new Set<string>();
      while (cursor) {
        ancestors.add(cursor);
        cursor = tree.nodes.get(cursor)?.parentId;
      }
      expect(ancestors.has(branchNode!.id)).toBe(true);
    } finally {
      server.close();
      rmSync(d, { recursive: true, force: true });
    }
  }, 30_000);

  it("forks inherit the active rewound branch rather than the abandoned tip", async () => {
    const d = mkdtempSync(join(process.env.HOME ?? tmpdir(), "rewind-fork-"));
    const { server, url: u } = await fakeModel();
    try {
      const s = await createSession({
        cwd: d,
        model: "fake",
        config: {
          sandbox: { mode: "off" },
          permissionMode: "yolo",
          providers: {
            fake: {
              provider: "openai",
              baseURL: u,
              apiKey: "x",
              model: "fake",
              models: ["fake"],
            },
          },
        } as never,
      });
      await s.turns.prompt("first");
      await s.turns.prompt("second");
      await s.history.rewindConversation(undefined, { files: false });
      const child = await s.history.fork();
      expect(userTexts(child.history.getEvents())).toEqual(["first"]);
      expect((await child.history.rewindTargets()).map((t) => t.text)).toEqual(["first"]);
    } finally {
      server.close();
      rmSync(d, { recursive: true, force: true });
    }
  }, 30_000);

  it("can keep the files and rewind only the conversation", async () => {
    const d = mkdtempSync(join(process.env.HOME ?? tmpdir(), "rewind-keep-"));
    const { server, url: u } = await fakeModel();
    try {
      const s = await createSession({
        cwd: d,
        model: "fake",
        config: {
          sandbox: { mode: "off" },
          permissionMode: "yolo",
          providers: {
            fake: {
              provider: "openai",
              baseURL: u,
              apiKey: "x",
              model: "fake",
              models: ["fake"],
            },
          },
        } as never,
      });
      await s.turns.prompt("only");
      const r = await s.history.rewindConversation(undefined, { files: false });
      expect(r.deleted).toEqual([]);
      expect(existsSync(join(d, "f1.txt"))).toBe(true);
      expect(s.history.undoDepth()).toBe(1);
      expect(userTexts(s.history.getEvents())).toEqual([]);
      const reloaded = await createSession({
        cwd: d,
        sessionId: s.id,
        model: "fake",
        config: {
          sandbox: { mode: "off" },
          permissionMode: "yolo",
          providers: {
            fake: {
              provider: "openai",
              baseURL: u,
              apiKey: "x",
              model: "fake",
              models: ["fake"],
            },
          },
        } as never,
      });
      expect(reloaded.history.undoDepth()).toBe(1);
    } finally {
      server.close();
      rmSync(d, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("liveTranscript with rewind markers", () => {
  const msg = (id: string, role: "user" | "assistant"): Event => ({
    type: "message",
    id,
    role,
    content: [{ type: "text", text: id }],
  });

  it("voids a compaction inside the rewound span", () => {
    const log: Event[] = [
      msg("u1", "user"),
      msg("a1", "assistant"),
      msg("u2", "user"),
      msg("a2", "assistant"),
      { type: "compaction", summary: "S", keepFrom: 2 },
      msg("u3", "user"),
      { type: "rewind", toMessageId: "u2" },
      msg("u4", "user"),
    ];
    expect(liveTranscript(log).map((e) => (e.type === "message" ? e.id : e.type))).toEqual(["u1", "a1", "u4"]);
    expect(visibleHistory(log).map((e) => (e.type === "message" ? e.id : e.type))).toEqual(["u1", "a1", "u4"]);
  });

  it("keeps a compaction before the rewound span", () => {
    const log: Event[] = [
      msg("u1", "user"),
      { type: "compaction", summary: "S", keepFrom: 1 },
      msg("u2", "user"),
      msg("u3", "user"),
      { type: "rewind", toMessageId: "u3" },
    ];
    expect(liveTranscript(log).map((e) => (e.type === "message" ? e.id : e.type))).toEqual(["compaction", "u2"]);
  });
});

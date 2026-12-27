import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "@codepilot/session/session.js";
import { consumePathTriggeredSkills } from "@codepilot/session/skillPathTrigger.js";
import { readFileTool } from "@codepilot/tools/readFile.js";
import { writeFileTool } from "@codepilot/tools/writeFile.js";
import { editFileTool } from "@codepilot/tools/editFile.js";
import type { ChatProvider, StreamEvent } from "@codepilot/contracts/chatProvider.js";
import type { Event } from "../src/types.js";
import type { ToolContext } from "@codepilot/kernel/types.js";

const instantProvider: ChatProvider = {
  name: "mock",
  defaultModel: "mock",
  smallModel: "mock",
  async *stream(): AsyncIterable<StreamEvent> {
    yield { kind: "text_delta", messageId: "m", text: "ok" };
    yield { kind: "done", finishReason: "stop" };
  },
};

describe("path-triggered skills and hot reload", () => {
  let dir: string | undefined;
  let session: Session | undefined;

  afterEach(async () => {
    await session?.lifecycle.dispose().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
    session = undefined;
  });

  it("injects a matching path-scoped skill on read and keeps the cache prefix stable after a catalog reload", async () => {
    dir = mkdtempSync(join(tmpdir(), "cp-skill-trig-"));
    const skillDir = join(dir, ".codepilot", "skills", "ts-only");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: ts-only\ndescription: ts\npaths:\n  - src/**/*.ts\n---\nPATH_SKILL_BODY_UNIQUE\n");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "app.ts"), "export const n = 1;\n");
    writeFileSync(join(dir, "README.md"), "hi\n");

    session = new Session(`test_skill_trig_${Date.now()}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
      },
      model: "mock-model",
      provider: instantProvider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    await session.turns.prompt("hello");

    const prefix = session.systemPromptCache?.staticPrefix;
    const stable = session.systemPromptCache?.stableContext;
    expect(session.discoveredSkills.some((s) => s.name === "ts-only")).toBe(true);
    expect(session.systemPromptCache?.volatileSuffix ?? "").not.toContain("`ts-only`");

    const ctx = {
      cwd: dir,
      artifact: async () => "art",
      readArtifact: async () => "",
      consumeUnsurfacedSkills: (abs: string) =>
        consumePathTriggeredSkills(
          {
            id: session!.id,
            cwd: dir!,
            discoveredSkills: session!.discoveredSkills,
          },
          abs,
        ),
    } as ToolContext;
    const first = await readFileTool.execute({ path: "src/app.ts" }, ctx);
    expect(first.content).toContain("PATH_SKILL_BODY_UNIQUE");
    const second = await readFileTool.execute({ path: "src/app.ts" }, ctx);
    expect(second.content).not.toContain("PATH_SKILL_BODY_UNIQUE");
    const other = await readFileTool.execute({ path: "README.md" }, ctx);
    expect(other.content).not.toContain("PATH_SKILL_BODY_UNIQUE");

    await session.rebuildSystemPrompt({ scope: "volatile" });
    expect(session.systemPromptCache?.staticPrefix).toBe(prefix);
    expect(session.systemPromptCache?.stableContext).toBe(stable);
    const pathInjections = session.events.filter((e): e is Extract<Event, { type: "context_injection" }> => e.type === "context_injection");
    expect(pathInjections.some((e) => e.channel === "path_triggered_skills" && e.text.includes("PATH_SKILL_BODY_UNIQUE"))).toBe(true);

    mkdirSync(join(dir, ".codepilot", "skills", "hot-new"), {
      recursive: true,
    });
    writeFileSync(join(dir, ".codepilot", "skills", "hot-new", "SKILL.md"), "---\nname: hot-new\ndescription: added later\n---\nHOT_BODY\n");

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const tail = session.systemPromptCache?.volatileSuffix ?? "";
      if (tail.includes("hot-new")) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(session.systemPromptCache?.volatileSuffix ?? "").toContain("hot-new");
    expect(session.systemPromptCache?.staticPrefix).toBe(prefix);
    expect(session.systemPromptCache?.stableContext).toBe(stable);
    const injections = session.events.filter((e): e is Extract<Event, { type: "context_injection" }> => e.type === "context_injection");
    expect(injections.some((e) => e.channel === "skills" && e.text.includes("hot-new"))).toBe(true);
  });

  it("injects the same path-scoped skill on write and edit", async () => {
    dir = mkdtempSync(join(tmpdir(), "cp-skill-trig-we-"));
    const skillDir = join(dir, ".codepilot", "skills", "ts-only");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: ts-only\ndescription: ts\npaths:\n  - src/**/*.ts\n---\nPATH_SKILL_BODY_UNIQUE\n");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "app.ts"), "export const n = 1;\n");

    session = new Session(`test_skill_trig_we_${Date.now()}`, {
      cwd: dir,
      config: {
        provider: "openai",
        model: "mock-model",
        apiKey: "x",
        permissionMode: "yolo",
        sandbox: { mode: "off" },
        autoCompact: false,
        autoMemoryEnabled: false,
      },
      model: "mock-model",
      provider: instantProvider,
      pluginRuntimes: false,
    });
    await session.lifecycle.init();
    await session.turns.prompt("hello");

    const ctx = {
      cwd: dir,
      artifact: async () => "art",
      readArtifact: async () => "",
      consumeUnsurfacedSkills: (abs: string) =>
        consumePathTriggeredSkills(
          {
            id: session!.id,
            cwd: dir!,
            discoveredSkills: session!.discoveredSkills,
          },
          abs,
        ),
    } as ToolContext;
    const written = await writeFileTool.execute({ path: "src/created.ts", content: "export const n = 2;\n" }, ctx);
    expect(written.content).toContain("PATH_SKILL_BODY_UNIQUE");
    const edited = await editFileTool.execute(
      {
        path: "src/app.ts",
        search: "export const n = 1;",
        replace: "export const n = 3;",
      },
      ctx,
    );
    expect(edited.content).not.toContain("PATH_SKILL_BODY_UNIQUE");
  });
});

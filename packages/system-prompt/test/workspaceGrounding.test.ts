// Active-workspace grounding: a session is bound to its cwd/workspace_root
// project, and the project-instructions block names that workspace so a
// transcript or repository elsewhere on disk cannot silently become the
// subject of the conversation.

import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "@codepilot/system-prompt";
import type { EnvironmentProvider, EnvironmentSnapshot } from "@codepilot/platform/env.js";
import type { SystemPromptContext } from "../src/types.js";

const env: EnvironmentProvider = {
  async snapshot(cwd: string): Promise<EnvironmentSnapshot> {
    return {
      os: "linux 6.0.0 x64",
      platform: "linux",
      arch: "x64",
      release: "6.0.0",
      hostname: "ci-runner",
      user: "ci",
      shell: "/bin/bash",
      node: "v20.10.0",
      cwd,
      workspaceRoot: cwd,
      now: "2025-01-01T00:00:00Z",
      timezone: "UTC",
      git: { inRepo: true, root: cwd, branch: "main" },
    };
  },
};

function ctx(overrides: Partial<SystemPromptContext> = {}): SystemPromptContext {
  return {
    cwd: "/work/common-agent",
    memory: {},
    toolNames: ["bash", "read_file", "edit_file"],
    model: "m",
    provider: "anthropic",
    environmentProvider: env,
    ...overrides,
  } as SystemPromptContext;
}

describe("active workspace grounding", () => {
  it("binds this-project references to the session workspace and rejects prior-session rebinding", async () => {
    const out = await buildSystemPrompt(ctx());
    expect(out.staticPrefix).toMatch(/Stay on the active project/);
    expect(out.staticPrefix).toMatch(/Prior sessions, memory, or other repositories on disk never rebind this session's subject/);
    expect(out.staticPrefix).toMatch(/ask before exploring elsewhere/);
    expect(out.staticPrefix).toMatch(/of the active workspace/);
  });

  it("names the active workspace on the project-instructions block", async () => {
    const out = await buildSystemPrompt(
      ctx({
        memory: {
          instructions: "## Rules\n- Compile with Maven.",
        },
      }),
    );
    expect(out.dynamicSuffix).toContain("<project_instructions>\nActive workspace: /work/common-agent");
    expect(out.dynamicSuffix).toContain("These rules belong to the active workspace");
    expect(out.dynamicSuffix).toContain("- Compile with Maven.");
    expect(out.volatileSuffix).not.toContain("Active workspace:");
  });

  it("omits the instructions block when the workspace has no instruction files", async () => {
    const out = await buildSystemPrompt(ctx());
    expect(out.dynamicSuffix).not.toContain("<project_instructions>");
  });
});

import { describe, expect, it } from "vitest";
import type { ToolContext } from "@codepilot/kernel/types.js";
import { SubagentAdmission, type AdmitSpec, type AdmitVia } from "../src/subagentAdmission.js";
import { taskTool } from "../src/task.js";
import { makeCodeModeTool } from "../src/codeMode.js";
import { BackgroundSubagentRegistry } from "../src/subagentJobs.js";

function ctx(): ToolContext {
  return {
    cwd: "/tmp",
    sessionId: "spawn-contract",
    artifact: async () => "art",
    readArtifact: async () => "",
  };
}

function recordingAdmission(): {
  admission: SubagentAdmission;
  vias: AdmitVia[];
} {
  const admission = new SubagentAdmission();
  const vias: AdmitVia[] = [];
  const original = admission.admit.bind(admission);
  admission.admit = (spec: AdmitSpec) => {
    vias.push(spec.via);
    return original(spec);
  };
  return { admission, vias };
}

const runner = {
  run: async () => ({ conclusion: "ok", steps: 1, ok: true as const }),
};

describe("four spawn paths share the admission contract", () => {
  it("task fan-out admits through the shared gate", async () => {
    const { admission, vias } = recordingAdmission();
    const tool = Object.assign(Object.create(taskTool), {
      runner,
      admission,
    });
    const result = await tool.execute({ objective: "inspect the cache" }, ctx());
    expect(result.isError).toBeFalsy();
    expect(vias).toEqual(["task"]);
  });

  it("team dispatch admits through the shared gate", async () => {
    const { admission, vias } = recordingAdmission();
    const tool = Object.assign(Object.create(taskTool), {
      runner,
      admission,
    });
    const result = await tool.execute(
      {
        team: [
          { role: "leader", objective: "inspect" },
          { role: "worker", objective: "check" },
        ],
      },
      ctx(),
    );
    expect(result, result.content).toMatchObject({ isError: false });
    expect(vias[0]).toBe("team");
  });

  it("background dispatch admits as task, or detached when the host detaches", async () => {
    const registry = new BackgroundSubagentRegistry();
    const inProcess = recordingAdmission();
    const local = Object.assign(Object.create(taskTool), {
      runner,
      admission: inProcess.admission,
      backgroundRegistry: registry,
    });
    await local.execute({ objective: "watch", run: "background" }, ctx());
    expect(inProcess.vias).toEqual(["task"]);

    const detached = recordingAdmission();
    const remote = Object.assign(Object.create(taskTool), {
      runner,
      admission: detached.admission,
      backgroundRegistry: new BackgroundSubagentRegistry(),
      detachedContext: {
        enabled: true,
        stateDir: "/tmp",
        permissionMode: () => "auto",
        permissionRules: [],
        sandboxSnapshot: {},
        deliveryRoots: () => [],
      },
    });
    await remote.execute({ objective: "watch", run: "background" }, ctx()).catch(() => undefined);
    expect(detached.vias).toEqual(["detached"]);
  });

  it("code mode agent() admits through the shared gate", async () => {
    const { admission, vias } = recordingAdmission();
    const tool = makeCodeModeTool(undefined, {
      getRunner: () => runner,
      getAdmission: () => admission,
      sandboxActive: false,
    });
    const result = await tool.execute({ code: 'return await agent("inspect the cache");' }, {
      ...ctx(),
      config: { codeMode: { runtime: "vm" } },
    } as ToolContext);
    expect(result.isError).toBeFalsy();
    expect(vias).toEqual(["code_mode"]);
  });
});

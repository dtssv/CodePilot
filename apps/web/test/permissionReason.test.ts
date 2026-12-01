import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getLocale, setLocale } from "../src/i18n.js";
import { localizePermissionReason } from "../src/permissionReason.js";

describe("localizePermissionReason", () => {
  let prev: ReturnType<typeof getLocale>;
  beforeEach(() => {
    prev = getLocale();
    setLocale("zh");
  });
  afterEach(() => {
    setLocale(prev);
  });

  it("translates background job stop / stdin / output reasons", () => {
    expect(
      localizePermissionReason("Stop background job job_1 (running): npm test"),
    ).toBe("停止后台任务 job_1 (running)：npm test");
    expect(
      localizePermissionReason("Send stdin to background job job_2: echo hi"),
    ).toBe("向后台任务 job_2 发送 stdin：echo hi");
    expect(
      localizePermissionReason("Read output of background job job_3 (exited): sleep 1"),
    ).toBe("读取后台任务 job_3 (exited) 的输出：sleep 1");
  });

  it("translates unknown-job suffix", () => {
    expect(
      localizePermissionReason("Stop a background shell job (SIGTERM). (unknown job job_9)"),
    ).toBe("停止后台 shell 任务（SIGTERM）。（未知任务 job_9）");
  });

  it("translates mode-switch / plan-done reasons", () => {
    expect(
      localizePermissionReason(
        "Switch collaboration mode to plan. Allow once = this switch; Always allow = auto-accept future mode suggestions. need a design",
      ),
    ).toBe(
      "切换协作模式到 plan。允许一次 = 仅本次切换；始终允许 = 自动接受后续模式建议。 need a design",
    );
    expect(localizePermissionReason("Approve plan and switch to agent mode.")).toBe(
      "批准计划并切换到 agent 模式。",
    );
  });
});

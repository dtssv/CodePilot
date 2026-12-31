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
    expect(localizePermissionReason("Stop background job job_1 (running): npm test")).toBe("停止后台任务 job_1 (running)：npm test");
    expect(localizePermissionReason("Send stdin to background job job_2: echo hi")).toBe("向后台任务 job_2 发送 stdin：echo hi");
    expect(localizePermissionReason("Read output of background job job_3 (exited): sleep 1")).toBe("读取后台任务 job_3 (exited) 的输出：sleep 1");
  });

  it("translates unknown-job suffix", () => {
    expect(localizePermissionReason("Stop a background shell job (SIGTERM). (unknown job job_9)")).toBe("停止后台 shell 任务（SIGTERM）。（未知任务 job_9）");
  });

  it("translates sandbox escalation justification sentences and raw-network scopes", () => {
    const network = localizePermissionReason(
      "Tool bash will execute a shell command. " +
        "SANDBOX ESCALATION: this command will retry with network access widened for api.example.com; filesystem writes stay confined to the sandbox. " +
        "Reason: OS sandbox blocked this command (network denial); retrying with network access widened for this one command.",
    );
    expect(network).toContain("原因：");
    expect(network).toContain("网络拒绝");
    expect(network).toContain("放宽网络访问");
    expect(network).not.toContain("OS sandbox blocked");
    expect(network).not.toContain("network denial");

    const raw = localizePermissionReason(
      " SANDBOX ESCALATION: this command will retry with network access widened for this one command (raw network/ICMP to 1.1.1.1, bypassing the sandbox proxy); filesystem writes stay confined to the sandbox. " +
        "Reason: OS sandbox blocked this command (network denial); retrying with network access widened (raw network/ICMP to 1.1.1.1) for this one command.",
    );
    expect(raw).toContain("原始网络/ICMP");
    expect(raw).toContain("1.1.1.1");
    expect(raw).not.toContain("bypassing the sandbox proxy");
    expect(raw).not.toContain("retrying with");

    const read = localizePermissionReason(
      "Reason: OS sandbox blocked this command (read denial); retrying with host reads reopened while writes stay jailed for this one command.",
    );
    expect(read).toContain("读取拒绝");
    expect(read).toContain("重新开放主机读取");
    const dropped = localizePermissionReason("Reason: OS sandbox blocked this command (write denial); retrying with the jail dropped for this one command.");
    expect(dropped).toContain("写入拒绝");
    expect(dropped).toContain("完全解除沙箱限制");
  });

  it("translates plugin prefix, ask rule, git config, network upload, and scheduled-shell reasons", () => {
    expect(localizePermissionReason('[plugin "fmt"] Read-only tool (fmt_read)')).toBe("[插件“fmt”] 只读工具（fmt_read）");
    expect(localizePermissionReason('Tool bash will execute a shell command. Matched ask rule "Bash(npm *)".')).toContain("匹配询问规则“Bash(npm *)”");
    expect(
      localizePermissionReason(
        "Tool bash will execute a shell command. GIT CONFIG: this changes repository configuration that can select hooks or helper commands.",
      ),
    ).toContain("Git 配置");
    expect(
      localizePermissionReason(
        "Tool bash will execute a shell command. NETWORK UPLOAD: scp moves files to or from a remote host; it may send local data off this machine.",
      ),
    ).toContain("scp 会在本机与远程主机之间传输文件");
    expect(
      localizePermissionReason(
        "Create a scheduled shell automation. The exact command and working directory are approval-bound; future edits must be approved again, and execution runs sandboxed without secret environment variables.",
      ),
    ).toContain("创建计划 shell 自动化");
  });

  it("translates code_mode detected-effect summaries and opaque notices", () => {
    expect(
      localizePermissionReason(
        "Tool code_mode will run a JavaScript script; nested tool calls are permission-checked separately. Detected script effects: network (api.github.com).",
      ),
    ).toContain("检测到脚本能力：网络访问（api.github.com）。");
    expect(
      localizePermissionReason(
        "Tool code_mode will run a JavaScript script; nested tool calls are permission-checked separately. Detected script effects: shell commands, file writes.",
      ),
    ).toContain("shell 命令、文件写入");
    expect(
      localizePermissionReason(
        "Tool code_mode will run a JavaScript script; nested tool calls are permission-checked separately. Detected script effects: dynamic or obfuscated calls; always-allow is unavailable for this script.",
      ),
    ).toContain("动态或混淆调用");
  });

  it("translates mode-switch / plan-done reasons", () => {
    expect(
      localizePermissionReason(
        "Switch collaboration mode to plan. Allow once = this switch; Always allow = auto-accept future mode suggestions. need a design",
      ),
    ).toBe("切换协作模式到 plan。允许一次 = 仅本次切换；始终允许 = 自动接受后续模式建议。 need a design");
    expect(localizePermissionReason("Approve plan and switch to agent mode.")).toBe("批准计划并切换到 agent 模式。");
  });
});

import { describe, expect, it } from "vitest";
import { detectUiLocale, setUiLocale, t, ZH } from "../src/locale.js";

describe("ui locale", () => {
  it("keeps English keys as the default copy", () => {
    setUiLocale("en");
    expect(t("Deny")).toBe("Deny");
  });

  it("translates known keys in Chinese and interpolates names", () => {
    setUiLocale("zh");
    expect(t("Deny")).toBe(ZH.Deny);
    expect(t('Requested by plugin "{name}".', { name: "fmt" })).toContain("fmt");
    setUiLocale("en");
  });

  it("detects zh locales", () => {
    expect(detectUiLocale("zh-CN")).toBe("zh");
    expect(detectUiLocale("en-US")).toBe("en");
  });
});

describe("shared approval copy localization", () => {
  it("translates trigger, reason, plugin, deferred and question copy through the shared table", async () => {
    const { permissionTriggerLine } = await import("../src/permissionExplanation.js");
    const { localizePermissionReason } = await import("../src/permissionReason.js");
    const { permissionDeferredWhileTypingCopy, permissionPluginSourceCopy, sandboxEscalationAlwaysAllowCopy } = await import("../src/permissionCopy.js");
    const { questionSourceCopy } = await import("../src/questionCopy.js");
    setUiLocale("zh");
    try {
      expect(permissionDeferredWhileTypingCopy()).toBe("请先完成输入，审批会在之后出现。");
      expect(permissionPluginSourceCopy("fmt")).toContain("fmt");
      expect(permissionPluginSourceCopy("fmt")).toContain("由插件");
      expect(sandboxEscalationAlwaysAllowCopy({ denialKind: "network", network: true, hosts: ["api.example.com"] })).toBe("始终允许网络放行");
      expect(permissionTriggerLine({ kind: "ask-rule", detail: "Bash(npm test)", ruleScope: "project" })).toBe(
        "由项目配置规则“Bash(npm test)”询问（适用于本项目）",
      );
      expect(permissionTriggerLine({ kind: "sensitive-floor", detail: "git-metadata" })).toBe("因为目标位于仓库元数据内");
      expect(localizePermissionReason("Tool bash will execute a shell command.")).toBe("工具 bash 将执行 shell 命令。");
      expect(localizePermissionReason("Tool code_mode will run a JavaScript script; nested tool calls are permission-checked separately.")).toBe(
        "工具 code_mode 将运行 JavaScript 脚本；嵌套工具调用会单独进行权限检查。",
      );
      expect(localizePermissionReason("Stop a background shell job (SIGTERM).")).toBe("停止后台 shell 任务（SIGTERM）。");
      expect(
        localizePermissionReason('[plugin "fmt"] Tool fmt will modify files.'),
      ).toBe("[插件“fmt”] 工具 fmt 将修改文件。");
      expect(localizePermissionReason('Tool bash will execute a shell command. Matched ask rule "Bash(rm *)".')).toContain(
        "匹配询问规则“Bash(rm *)”",
      );
      expect(
        localizePermissionReason("Tool bash will execute a shell command. GIT CONFIG: this changes repository configuration that can select hooks or helper commands."),
      ).toContain("Git 配置");
      expect(
        localizePermissionReason("Tool bash will execute a shell command. NETWORK UPLOAD: curl -d sends local data; it may send local data off this machine."),
      ).toBe("工具 bash 将执行 shell 命令。 网络上传：curl -d 会发送本地数据；可能会将本地数据发送到本机之外。");
      expect(
        localizePermissionReason(
          "Create a scheduled shell automation. The exact command and working directory are approval-bound; future edits must be approved again, and execution runs sandboxed without secret environment variables.",
        ),
      ).toContain("创建计划 shell 自动化");
      expect(questionSourceCopy({ kind: "mcp", server: "notes" })).toBe("MCP 服务器 “notes” 正在询问");
      expect(questionSourceCopy()).toBe("CodePilot 正在询问");

      const { permissionProfileCopy } = await import("../src/permissionCopy.js");
      const { networkBlockedReason } = await import("../src/networkCopy.js");
      const profile = permissionProfileCopy({
        permissionMode: "ask",
        sandboxMode: "workspace-write",
        backend: "wsl-bwrap",
        enforcement: "full",
        missing: [],
        network: { mode: "off", allowCount: 0, defaulted: true },
        filesystem: { strictReadModel: false, writableRootCount: 1, readableRootCount: 0, protectedSubpathCount: 0 },
        classifierActive: false,
        ignoringPersistedAllows: false,
        summary: [],
        warnings: [],
      });
      expect(profile.summary.join("\n")).toContain("所有未匹配到规则的调用都需要审批");
      expect(profile.summary.join("\n")).toContain("工作区可写 OS 沙箱");
      expect(profile.summary.join("\n")).toContain("网络访问已被阻止");
      expect(networkBlockedReason("wsl-bwrap")).toContain("wsl-bwrap");
      expect(networkBlockedReason("wsl-bwrap")).toContain("网络已被阻止");
    } finally {
      setUiLocale("en");
    }
  });
});

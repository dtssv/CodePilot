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
      expect(localizePermissionReason("Stop a background shell job (SIGTERM).")).toBe("停止后台 shell 任务（SIGTERM）。");
      expect(questionSourceCopy({ kind: "mcp", server: "notes" })).toBe("MCP 服务器 “notes” 正在询问");
      expect(questionSourceCopy()).toBe("CodePilot 正在询问");
    } finally {
      setUiLocale("en");
    }
  });
});

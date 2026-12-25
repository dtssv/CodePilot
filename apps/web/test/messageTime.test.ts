import { describe, expect, it } from "vitest";
import { formatUserMessageTime } from "../src/state/messageTime.js";
import { toolExitCode } from "../src/state/toolResultDisplay.js";

describe("formatUserMessageTime", () => {
  it("renders the short stamp in Chinese and English", () => {
    const at = new Date(2026, 11, 21, 10, 50).getTime();
    expect(formatUserMessageTime(at, "zh")).toBe("12月21日 10:50");
    expect(formatUserMessageTime(at, "en")).toBe("Dec 21 10:50");
  });

  it("returns empty for a missing timestamp", () => {
    expect(formatUserMessageTime(0, "zh")).toBe("");
  });
});

describe("toolExitCode", () => {
  it("reads exit_code from a shell result body", () => {
    expect(toolExitCode("sandbox: on\nexit_code: 1 extra\nfailed")).toBe(1);
    expect(toolExitCode("ok")).toBeUndefined();
  });
});

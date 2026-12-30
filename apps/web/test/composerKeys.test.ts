import { describe, expect, it, vi } from "vitest";
import { handleTextareaKeyDown, type HistoryRefs } from "../src/components/chrome/composerTextareaKeys.js";
import type { SendKey } from "../src/prefs.js";

function keyEvent(key: string, opts: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {}) {
  return {
    key,
    ctrlKey: opts.ctrlKey === true,
    metaKey: opts.metaKey === true,
    shiftKey: opts.shiftKey === true,
    nativeEvent: { isComposing: false },
    keyCode: 0,
    preventDefault: vi.fn(),
  } as unknown as React.KeyboardEvent<HTMLTextAreaElement>;
}

function ctx(sendKey: SendKey, busy: boolean, send = vi.fn(), onStop = vi.fn()) {
  const hist: HistoryRefs = {
    idx: { current: -1 },
    draft: { current: "" },
    value: { current: "" },
  };
  return {
    send,
    onStop,
    hist,
    args: {
      value: "hello",
      textareaRef: { current: null },
      trigger: null,
      setTrigger: () => {},
      onChange: () => {},
      sendKey,
      busy,
      send,
      onStop,
      hist,
    },
  };
}

describe("composer keyboard delivery", () => {
  it("Enter steers while busy and Ctrl+Enter queues, even with mod-enter preference", () => {
    const enter = ctx("mod-enter", true);
    const enterEvent = keyEvent("Enter");
    handleTextareaKeyDown(enterEvent, enter.args);
    expect(enterEvent.preventDefault).toHaveBeenCalled();
    expect(enter.send).toHaveBeenCalledWith("steer");

    const queue = ctx("mod-enter", true);
    const queueEvent = keyEvent("Enter", { ctrlKey: true });
    handleTextareaKeyDown(queueEvent, queue.args);
    expect(queueEvent.preventDefault).toHaveBeenCalled();
    expect(queue.send).toHaveBeenCalledWith("queue");
  });

  it("idle mod-enter inserts a newline on Enter and sends on Ctrl+Enter", () => {
    const plain = ctx("mod-enter", false);
    const plainEvent = keyEvent("Enter");
    handleTextareaKeyDown(plainEvent, plain.args);
    expect(plainEvent.preventDefault).not.toHaveBeenCalled();
    expect(plain.send).not.toHaveBeenCalled();

    const mod = ctx("mod-enter", false);
    const modEvent = keyEvent("Enter", { ctrlKey: true });
    handleTextareaKeyDown(modEvent, mod.args);
    expect(modEvent.preventDefault).toHaveBeenCalled();
    expect(mod.send).toHaveBeenCalledWith("auto");
  });

  it("idle Enter sends and Shift+Enter keeps the newline", () => {
    const idle = ctx("enter", false);
    const enterEvent = keyEvent("Enter");
    handleTextareaKeyDown(enterEvent, idle.args);
    expect(enterEvent.preventDefault).toHaveBeenCalled();
    expect(idle.send).toHaveBeenCalledWith("auto");

    const shift = ctx("enter", false);
    const shiftEvent = keyEvent("Enter", { shiftKey: true });
    handleTextareaKeyDown(shiftEvent, shift.args);
    expect(shiftEvent.preventDefault).not.toHaveBeenCalled();
    expect(shift.send).not.toHaveBeenCalled();
  });
});

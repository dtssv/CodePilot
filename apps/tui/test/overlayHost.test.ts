// biome-ignore-all lint/suspicious/noControlCharactersInRegex: matching ANSI/control bytes is the purpose
import { EventEmitter } from "node:events";
import { render } from "ink";
import React from "react";
import { describe, expect, it } from "vitest";
import { OverlayHost } from "../src/ui/app/OverlayHost.js";

function renderText(el: React.ReactElement, columns = 100): string {
  const out = Object.assign(new EventEmitter(), {
    columns,
    rows: 30,
    isTTY: false,
    frames: [] as string[],
    write(chunk: string) {
      this.frames.push(chunk);
      return true;
    },
  });
  const app = render(el, {
    stdout: out as never,
    debug: true,
    patchConsole: false,
  });
  app.unmount();
  // Ink's CI unmount appends `lastOutput + "\n"`. Debug mode never stores
  // lastOutput, so that frame is a blank line after the real paint.
  const frames = out.frames.map((frame) => frame.replace(/\u001b\[[0-9;]*m/g, ""));
  const painted = [...frames].reverse().find((frame) => frame.trim().length > 0);
  return painted ?? frames.at(-1) ?? "";
}

const selectOverlay = {
  title: "pick-a-model",
  options: [{ value: "a", label: "alpha" }],
  onPick: () => {},
};
const textOverlay = {
  title: "enter-a-name",
  onSubmit: () => {},
};

function host(props: { select?: typeof selectOverlay | null; text?: typeof textOverlay | null }) {
  return React.createElement(OverlayHost, {
    selectOverlay: props.select ?? null,
    setSelectOverlay: () => {},
    textOverlay: props.text ?? null,
    setTextOverlay: () => {},
  });
}

describe("OverlayHost", () => {
  it("renders the select overlay when only it is set", () => {
    const text = renderText(host({ select: selectOverlay }));
    expect(text).toContain("pick-a-model");
    expect(text).not.toContain("enter-a-name");
  });

  it("select wins over text when both are set — the priority the ternary chain encoded", () => {
    const text = renderText(host({ select: selectOverlay, text: textOverlay }));
    expect(text).toContain("pick-a-model");
    expect(text).not.toContain("enter-a-name");
  });

  it("renders the text overlay when only it is set", () => {
    const text = renderText(host({ text: textOverlay }));
    expect(text).toContain("enter-a-name");
  });

  it("renders nothing when neither overlay is set", () => {
    const text = renderText(host({}));
    expect(text.trim()).toBe("");
  });
});

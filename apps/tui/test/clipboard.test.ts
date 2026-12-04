import { describe, expect, it } from "vitest";
import { clipboardCandidates } from "../src/ui/clipboard.js";

describe("clipboardCandidates", () => {
  it("uses pbcopy on macOS", () => {
    expect(clipboardCandidates("darwin")).toEqual([["pbcopy"]]);
  });

  it("forces a plain-text MIME type for wl-copy", () => {
    // wl-copy guesses MIME types from content; text that starts like a known
    // format gets tagged as non-text and clipboard managers discard it.
    // The explicit type keeps every copy pasteable.
    const wl = clipboardCandidates("linux").find((c) => c[0] === "wl-copy");
    expect(wl).toEqual(["wl-copy", "--type", "text/plain"]);
  });

  it("offers xclip and xsel fallbacks on linux", () => {
    const cmds = clipboardCandidates("linux").map((c) => c[0]);
    expect(cmds).toEqual(["wl-copy", "xclip", "xsel"]);
  });

  it("uses clip on windows", () => {
    expect(clipboardCandidates("win32")).toEqual([["clip"]]);
  });
});

import { describe, expect, it } from "vitest";
import { createPasteReassembler } from "../src/ui/pasteStdin.js";

describe("paste reassembler", () => {
  it("passes ordinary keystrokes through untouched", () => {
    const r = createPasteReassembler();
    expect(r("hello")).toBe("hello");
    expect(r("\x1b[A")).toBe("\x1b[A"); // arrow keys unaffected
  });

  it("emits a complete paste as one event", () => {
    const r = createPasteReassembler();
    expect(r("\x1b[200~a\nb\x1b[201~")).toBe("\x1b[200~a\nb\x1b[201~");
  });

  it("buffers a fragmented paste until the end marker arrives", () => {
    const r = createPasteReassembler();
    expect(r("\x1b[200~first line\nsec")).toBe("");
    expect(r("ond line\nthird")).toBe("");
    expect(r(" line\x1b[201~")).toBe("\x1b[200~first line\nsecond line\nthird line\x1b[201~");
  });

  it("passes pre-paste keystrokes through before buffering", () => {
    const r = createPasteReassembler();
    expect(r("ab\x1b[200~paste")).toBe("ab");
    expect(r(" content\x1b[201~")).toBe("\x1b[200~paste content\x1b[201~");
  });

  it("flushes trailing input after the paste end", () => {
    const r = createPasteReassembler();
    expect(r("\x1b[200~x\ny\x1b[201~")).toBe("\x1b[200~x\ny\x1b[201~");
    expect(r("z")).toBe("z");
  });

  it("handles end-of-paste and trailing keys in the same chunk", () => {
    const r = createPasteReassembler();
    expect(r("\x1b[200~a\nb")).toBe("");
    expect(r("\x1b[201~tailkey")).toBe("\x1b[200~a\nb\x1b[201~tailkey");
  });
});

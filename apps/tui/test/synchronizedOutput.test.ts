import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { SYNC_BEGIN, SYNC_END, wrapSynchronizedStdout } from "../src/ui/synchronizedOutput.js";

describe("synchronized output", () => {
  it("brackets every frame write with DEC 2026 begin and end", () => {
    const chunks: string[] = [];
    const real = Object.assign(new EventEmitter(), {
      columns: 80,
      rows: 24,
      isTTY: true,
      write(chunk: string) {
        chunks.push(chunk);
        return true;
      },
    }) as unknown as NodeJS.WriteStream;
    const out = wrapSynchronizedStdout(real);
    out.write("frame-one\n");
    expect(chunks.join("")).toBe(`${SYNC_BEGIN}frame-one\n${SYNC_END}`);
  });
});

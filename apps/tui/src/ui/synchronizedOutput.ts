/**
 * DEC private mode 2026: the terminal holds the previous frame until the
 * matching end sequence, so a multi-write Ink paint does not flash.
 */
import { Writable } from "node:stream";

export const SYNC_BEGIN = "\u001b[?2026h";
export const SYNC_END = "\u001b[?2026l";

export function wrapSynchronizedStdout(real: NodeJS.WriteStream): NodeJS.WriteStream {
  const out = new Writable({
    write(chunk: Buffer | string, _enc, done): void {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (text.length === 0) {
        done();
        return;
      }
      real.write(`${SYNC_BEGIN}${text}${SYNC_END}`);
      done();
    },
  }) as unknown as NodeJS.WriteStream;
  Object.assign(out, {
    columns: real.columns,
    rows: real.rows,
    isTTY: real.isTTY,
  });
  const onResize = (): void => {
    Object.assign(out, { columns: real.columns, rows: real.rows });
    out.emit("resize");
  };
  real.on("resize", onResize);
  return out;
}

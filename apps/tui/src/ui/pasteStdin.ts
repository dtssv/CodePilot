// Bracketed-paste reassembly below ink. PTYs fragment writes arbitrarily, so
// a paste's end marker can land in a later read than its start; unbuffered,
// the content's own newlines then arrive as lone LF input events — which the
// input box reads as submit. Pasting a multiline error log would fire one
// prompt per line. This stream reassembles the bracketed region before ink
// parses anything: paste content always arrives as one input event whose
// newlines are interior bytes of a larger string, never a bare submit byte.

import { PassThrough } from "node:stream";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

export interface PasteReassembly {
  /** bytes the input stack may consume now (empty when mid-paste) */
  output: string;
}

/** Incremental reassembler: feed stdin chunks, emit paste-complete output. */
export function createPasteReassembler(): (chunk: string) => string {
  let buffered: string | null = null;
  return (chunk: string): string => {
    if (buffered !== null) {
      buffered += chunk;
      const end = buffered.indexOf(PASTE_END);
      if (end < 0) return "";
      const out = buffered.slice(0, end + PASTE_END.length);
      const rest = buffered.slice(end + PASTE_END.length);
      buffered = null;
      return out + (rest ? chunk0(  rest) : "");
    }
    return chunk0(chunk);
    function chunk0(text: string): string {
      const start = text.indexOf(PASTE_START);
      if (start < 0) return text;
      const end = text.indexOf(PASTE_END, start);
      if (end >= 0) return text; // complete already — nothing to reassemble
      // paste starts but does not finish inside this chunk: pass the pre-paste
      // bytes through, hold the rest until the end marker arrives.
      buffered = text.slice(start);
      return text.slice(0, start);
    }
  };
}

/**
 * A process.stdin-shaped proxy for ink that reassembles bracketed paste.
 * ink calls setRawMode/isTTY-ish methods and subscribes to data events; all
 * of it delegates to the real stdin, only the emitted data is transformed.
 */
export function pasteReassemblingStdin(stdin: NodeJS.ReadStream): NodeJS.ReadStream {
  const reassemble = createPasteReassembler();
  const proxy = new PassThrough() as NodeJS.ReadStream & PassThrough;
  stdin.on("data", (chunk: Buffer | string) => {
    const out = reassemble(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    if (out) proxy.write(out);
  });
  stdin.on("end", () => proxy.end());
  stdin.on("error", (err) => proxy.destroy(err));
  // ink probes/calls these on the stream it is given — delegate everything.
  const real = stdin as unknown as {
    ref?: () => unknown;
    unref?: () => unknown;
    fd?: number;
  };
  Object.assign(proxy, {
    isTTY: stdin.isTTY,
    setRawMode: (mode: boolean): NodeJS.ReadStream => {
      stdin.setRawMode(mode);
      return proxy as unknown as NodeJS.ReadStream;
    },
    ref: (): NodeJS.ReadStream => {
      real.ref?.();
      return proxy as unknown as NodeJS.ReadStream;
    },
    unref: (): NodeJS.ReadStream => {
      real.unref?.();
      return proxy as unknown as NodeJS.ReadStream;
    },
    ...(real.fd !== undefined ? { fd: real.fd } : {}),
  });
  return proxy as unknown as NodeJS.ReadStream;
}

import type { BrowserActionError } from "./types.js";

/** Structured browser failure. Tools translate the code into model-legible
 * recovery language; the backend never throws raw host errors across the
 * contract boundary. */
export class BrowserError extends Error {
  readonly code: BrowserActionError | "no_such_tab";

  constructor(code: BrowserActionError | "no_such_tab", message: string) {
    super(message);
    this.name = "BrowserError";
    this.code = code;
  }
}

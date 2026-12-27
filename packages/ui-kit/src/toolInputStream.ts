/**
 * Stream state for one in-flight tool call's partial JSON input. The render
 * facts (bytes, closed path, content preview) are recomputed into a fresh
 * object per piece so host rows keep immutable-update semantics; the parse
 * machinery keeps its identity across pieces and is never render input.
 * Everything drops at the seal, when the authoritative input replaces it.
 */

import { RootStringTracker, StreamingJsonParser } from "@codepilot/jsonstream";

/** Parse machinery of one input stream. Mutated by `feedToolInputStream`;
 * never read by renderers. */
export interface ToolInputStreamMachine {
  readonly parser: StreamingJsonParser;
  readonly tracker: RootStringTracker;
  /** Newlines counted per root member, incremented per streamed piece so a
   * growing document never costs a recount. */
  readonly lines: Map<string, number>;
}

export interface ToolInputStreamContentPreview {
  /** Root member the preview was taken from (content / patch / …). */
  readonly member: string;
  readonly chars: number;
  readonly lines: number;
  /** Last few lines of the member, bounded — what the user watches grow. */
  readonly tail: string;
}

export interface ToolInputStreamState {
  readonly machine: ToolInputStreamMachine;
  /** Partial-json chars received so far (monotonic). */
  readonly bytes: number;
  /** The root `path` member once its string has closed — never a partial
   * value, so a half-read path can neither render nor authorize anything. */
  readonly path?: string | undefined;
  /** Preview of the largest string member, once it is big enough to be
   * interesting. */
  readonly content?: ToolInputStreamContentPreview | undefined;
}

const TAIL_LINES = 4;
const TAIL_CHARS = 240;
/** Below this a string member is ordinary input, not a content preview. */
const CONTENT_MIN_CHARS = 80;

export function createToolInputStream(): ToolInputStreamState {
  return {
    machine: {
      parser: new StreamingJsonParser(),
      tracker: new RootStringTracker(),
      lines: new Map(),
    },
    bytes: 0,
  };
}

function countNewlines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
  return count;
}

function tailOf(text: string): string {
  let start = Math.max(0, text.length - TAIL_CHARS * 4);
  if (start > 0) {
    const nl = text.indexOf("\n", start);
    start = nl >= 0 ? nl + 1 : start;
  }
  let tail = text.slice(start);
  const lines = tail.split("\n");
  if (lines.length > TAIL_LINES) tail = lines.slice(-TAIL_LINES).join("\n");
  if (tail.length > TAIL_CHARS) tail = tail.slice(-TAIL_CHARS);
  return tail;
}

/** Fold one piece of partial JSON into the stream state. Returns a fresh
 * state object; the machine identity is stable. */
export function feedToolInputStream(state: ToolInputStreamState, partialJson: string): ToolInputStreamState {
  const { machine } = state;
  const changes = machine.parser.append(partialJson);
  machine.tracker.apply(changes);
  for (const change of changes) {
    if (change.path.length !== 1 || typeof change.path[0] !== "string") continue;
    const key = change.path[0];
    if (change.kind === "set" && typeof change.value === "string") {
      machine.lines.set(key, countNewlines(change.value));
    } else if (change.kind === "append") {
      machine.lines.set(key, (machine.lines.get(key) ?? 0) + countNewlines(change.text));
    }
  }

  const pathEntry = machine.tracker.get("path");
  const path = pathEntry?.closed === true ? pathEntry.text : undefined;

  let content: ToolInputStreamContentPreview | undefined;
  for (const [member, entry] of machine.tracker.entries()) {
    if (member === "path") continue;
    if (entry.text.length < CONTENT_MIN_CHARS) continue;
    if (content !== undefined && entry.text.length <= content.chars) continue;
    content = {
      member,
      chars: entry.text.length,
      lines: (machine.lines.get(member) ?? 0) + 1,
      tail: tailOf(entry.text),
    };
  }

  return {
    machine,
    bytes: state.bytes + partialJson.length,
    ...(path !== undefined ? { path } : {}),
    ...(content !== undefined ? { content } : {}),
  };
}

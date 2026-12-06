/**
 * HTTP record/replay for real-gateway evals: record, replay, passthrough, and
 * auto modes, header redaction, one JSON cassette per scenario.
 *
 * Providers call the global `fetch`, so the recorder swaps `globalThis.fetch`
 * for the duration of one eval run. Bodies are recorded as the chunk sequence
 * the client actually read, and a stream that errored while recording keeps
 * its error, so a real disconnect replays as a disconnect.
 *
 * Replay can inject faults per interaction: `eof` (body ends cleanly at a byte
 * offset — gateway closed early), `reset` (body errors at a byte offset — socket
 * reset / "terminated"), `status` (replace with e.g. 429/529).
 *
 * One recorder may be installed at a time (it patches a process global); run
 * recorded evals sequentially.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

export type RecordReplayMode = "auto" | "record" | "replay" | "passthrough";

export type ReplayFault =
  /** Body ends cleanly after `atByte` bytes (no final SSE event / [DONE]). */
  | { kind: "eof"; atByte: number }
  /** Body errors after `atByte` bytes, like a socket reset mid-stream. */
  | { kind: "reset"; atByte: number; message?: string }
  /** Replace the whole response (e.g. 429 rate limit, 529 overloaded). */
  | { kind: "status"; status: number; body?: string };

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface RecordedResponse {
  status: number;
  statusText?: string;
  headers: Record<string, string>;
  /** Text chunks in the order the client read them (SSE stays chunked). */
  chunks: string[];
  /** Set when the body errored while recording; replay re-raises it. */
  error?: string;
  /** Set when the run ended before the body was fully read. */
  incomplete?: boolean;
}

export interface CassetteInteraction {
  request: RecordedRequest;
  response: RecordedResponse;
}

export interface Cassette {
  version: 1;
  recordedAt: string;
  interactions: CassetteInteraction[];
}

export interface HttpRecorderOptions {
  cassettePath: string;
  /** Default `auto`: replay when the cassette exists, record otherwise. */
  mode?: RecordReplayMode;
  /** Header names (case-insensitive) stored as `[REDACTED]`. */
  redactHeaders?: readonly string[];
  /** Query parameters stored as `[REDACTED]`. */
  redactQuery?: readonly string[];
  /** Only these requests are recorded/replayed; others pass through. */
  include?: (url: URL) => boolean;
  /** Replay matcher. Default: same method and same origin + path. */
  match?: (incoming: RecordedRequest, recorded: RecordedRequest) => boolean;
  /** Replay-time faults keyed by interaction index (0-based). */
  faults?: Readonly<Record<number, ReplayFault>>;
}

export const REDACTED = "[REDACTED]";

/** Provider completion endpoints. The cassette layer is a patch mechanism for
 * webfetch/MCP traffic only: provider streams are reproduced from the session
 * log itself (log-driven replay), which unlike raw HTTP survives client-side
 * retry/failover semantics and needs no key-shaped matching. */
export const PROVIDER_API_HOSTS = new Set([
  "api.anthropic.com",
  "api.openai.com",
  "api.openai.azure.com",
  "openrouter.ai",
  "api.openrouter.ai",
  "generativelanguage.googleapis.com",
  "api.mistral.ai",
  "api.groq.com",
  "api.deepseek.com",
  "api.moonshot.cn",
  "api.moonshot.ai",
]);

export function isProviderApiUrl(url: URL): boolean {
  return PROVIDER_API_HOSTS.has(url.hostname) || url.hostname.endsWith(".openai.azure.com");
}

/** Default cassette scope: everything except provider completion APIs. */
export function nonProviderTraffic(url: URL): boolean {
  return !isProviderApiUrl(url);
}

const DEFAULT_REDACT_HEADERS = [
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "api-key",
  "x-goog-api-key",
  "cookie",
  "set-cookie",
];
const DEFAULT_REDACT_QUERY = ["key", "api_key", "apikey", "token", "access_token"];
// fetch already decoded the body; replaying these would mislabel it.
const DROP_RESPONSE_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding"]);

let installed: HttpRecorder | null = null;

export function resolveRecordMode(mode: RecordReplayMode, cassettePath: string): Exclude<RecordReplayMode, "auto"> {
  if (mode !== "auto") return mode;
  return existsSync(cassettePath) ? "replay" : "record";
}

function defaultMatch(incoming: RecordedRequest, recorded: RecordedRequest): boolean {
  if (incoming.method !== recorded.method) return false;
  const a = new URL(incoming.url);
  const b = new URL(recorded.url);
  return a.origin === b.origin && a.pathname === b.pathname;
}

export class HttpRecorder {
  readonly cassettePath: string;
  readonly mode: Exclude<RecordReplayMode, "auto">;
  readonly interactions: CassetteInteraction[] = [];
  private readonly opts: HttpRecorderOptions;
  private readonly redactHeaderSet: Set<string>;
  private readonly redactQuerySet: Set<string>;
  private original: typeof fetch | null = null;
  private cursor = 0;
  private pendingBodies = new Set<Promise<void>>();

  constructor(opts: HttpRecorderOptions) {
    this.opts = opts;
    this.cassettePath = opts.cassettePath;
    this.mode = resolveRecordMode(opts.mode ?? "auto", opts.cassettePath);
    this.redactHeaderSet = new Set(
      (opts.redactHeaders ?? DEFAULT_REDACT_HEADERS).map((h) => h.toLowerCase()),
    );
    this.redactQuerySet = new Set(opts.redactQuery ?? DEFAULT_REDACT_QUERY);
  }

  /** Replace `globalThis.fetch`. Loads the cassette first in replay mode. */
  async install(): Promise<void> {
    if (this.mode === "passthrough") return;
    if (installed) throw new Error("an HttpRecorder is already installed; run recorded evals sequentially");
    if (this.mode === "replay") {
      const raw = JSON.parse(await readFile(this.cassettePath, "utf8")) as Cassette;
      if (raw.version !== 1) throw new Error(`unsupported cassette version in ${this.cassettePath}`);
      this.interactions.push(...raw.interactions);
    }
    const original = globalThis.fetch;
    this.original = original;
    installed = this;
    (globalThis as { fetch: typeof fetch }).fetch = ((input: string | URL | Request, init?: RequestInit) =>
      this.handle(original, input, init)) as typeof fetch;
  }

  /** Restore `globalThis.fetch`; in record mode, write the cassette. */
  async uninstall(): Promise<void> {
    if (this.mode === "passthrough" || !this.original) return;
    (globalThis as { fetch: typeof fetch }).fetch = this.original;
    this.original = null;
    if (installed === this) installed = null;
    if (this.mode === "record") {
      // Bodies the run never finished reading stay marked incomplete.
      await Promise.race([
        Promise.all([...this.pendingBodies]),
        new Promise((r) => setTimeout(r, 50)),
      ]);
      const cassette: Cassette = {
        version: 1,
        recordedAt: new Date().toISOString(),
        interactions: this.interactions,
      };
      await mkdir(path.dirname(this.cassettePath), { recursive: true });
      await writeFile(this.cassettePath, JSON.stringify(cassette, null, 2), "utf8");
    }
  }

  private redactUrl(raw: string): string {
    const u = new URL(raw);
    for (const k of [...u.searchParams.keys()]) {
      if (this.redactQuerySet.has(k)) u.searchParams.set(k, REDACTED);
    }
    return u.toString();
  }

  private redactHeaders(h: Headers, drop?: Set<string>): Record<string, string> {
    const out: Record<string, string> = {};
    h.forEach((value, key) => {
      const k = key.toLowerCase();
      if (drop?.has(k)) return;
      out[k] = this.redactHeaderSet.has(k) ? REDACTED : value;
    });
    return out;
  }

  private async snapshot(req: Request, init?: RequestInit): Promise<RecordedRequest> {
    let body: string | undefined;
    if (typeof init?.body === "string") body = init.body;
    else if (req.body) body = await req.clone().text().catch(() => undefined);
    return {
      method: req.method,
      url: this.redactUrl(req.url),
      headers: this.redactHeaders(req.headers),
      ...(body !== undefined ? { body } : {}),
    };
  }

  private async handle(
    original: typeof fetch,
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> {
    // Clone a Request input so the snapshot never consumes the body the real
    // fetch still has to send.
    const req = new Request(input instanceof Request ? input.clone() : input, init);
    if (this.opts.include && !this.opts.include(new URL(req.url))) return original(input, init);
    const snap = await this.snapshot(req, init);
    if (this.mode === "record") return this.record(original, input, init, snap);
    return this.replay(snap, init?.signal ?? req.signal);
  }

  private async record(
    original: typeof fetch,
    input: string | URL | Request,
    init: RequestInit | undefined,
    request: RecordedRequest,
  ): Promise<Response> {
    const res = await original(input, init);
    const response: RecordedResponse = {
      status: res.status,
      ...(res.statusText ? { statusText: res.statusText } : {}),
      headers: this.redactHeaders(res.headers, DROP_RESPONSE_HEADERS),
      chunks: [],
      incomplete: true,
    };
    this.interactions.push({ request, response });
    if (!res.body) {
      delete response.incomplete;
      return res;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let settle: () => void = () => undefined;
    const done = new Promise<void>((r) => {
      settle = r;
    });
    this.pendingBodies.add(done);
    const finish = (): void => {
      this.pendingBodies.delete(done);
      settle();
    };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done: eof } = await reader.read();
          if (eof) {
            const tail = decoder.decode();
            if (tail) response.chunks.push(tail);
            delete response.incomplete;
            controller.close();
            finish();
            return;
          }
          const text = decoder.decode(value, { stream: true });
          if (text) response.chunks.push(text);
          controller.enqueue(value);
        } catch (err) {
          response.error = err instanceof Error ? err.message : String(err);
          delete response.incomplete;
          controller.error(err);
          finish();
        }
      },
      cancel(reason) {
        finish();
        return reader.cancel(reason);
      },
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }

  private replay(incoming: RecordedRequest, signal: AbortSignal | null | undefined): Response {
    const index = this.cursor;
    const hit = this.interactions[index];
    if (!hit) {
      throw new Error(`cassette ${this.cassettePath} exhausted at request #${index} (${incoming.method} ${incoming.url})`);
    }
    const match = this.opts.match ?? defaultMatch;
    if (!match(incoming, hit.request)) {
      throw new Error(
        `cassette ${this.cassettePath} mismatch at request #${index}: ` +
          `expected ${hit.request.method} ${hit.request.url}, got ${incoming.method} ${incoming.url}`,
      );
    }
    this.cursor += 1;
    const fault = this.opts.faults?.[index];
    if (fault?.kind === "status") {
      return new Response(fault.body ?? "", { status: fault.status });
    }
    const bytes = hit.response.chunks.map((c) => new TextEncoder().encode(c));
    const limit = fault ? fault.atByte : Number.POSITIVE_INFINITY;
    const endError =
      fault?.kind === "reset"
        ? new TypeError(fault.message ?? "terminated")
        : !fault && hit.response.error
          ? new TypeError(hit.response.error)
          : null;
    let i = 0;
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener(
          "abort",
          () => {
            try {
              controller.error(new DOMException("This operation was aborted", "AbortError"));
            } catch {
              /* already closed */
            }
          },
          { once: true },
        );
      },
      pull(controller) {
        if (signal?.aborted) return;
        const chunk = bytes[i];
        if (chunk && sent < limit) {
          const room = limit - sent;
          const piece = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
          i += 1;
          sent += piece.byteLength;
          controller.enqueue(piece);
          return;
        }
        if (endError) controller.error(endError);
        else controller.close();
      },
    });
    return new Response(body, {
      status: hit.response.status,
      ...(hit.response.statusText ? { statusText: hit.response.statusText } : {}),
      headers: hit.response.headers,
    });
  }
}

/** Run `fn` with a recorder installed; always uninstalls (and saves when recording). */
export async function withHttpRecorder<T>(opts: HttpRecorderOptions, fn: () => Promise<T>): Promise<T> {
  const rec = new HttpRecorder(opts);
  await rec.install();
  try {
    return await fn();
  } finally {
    await rec.uninstall();
  }
}

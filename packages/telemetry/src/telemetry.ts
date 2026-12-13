/**
 * OpenTelemetry-compatible telemetry — dependency-free OTLP/JSON traces over
 * HTTP (standard OTEL env vars). No endpoint → all no-ops; spans cover prompt,
 * llm_call, tool_call, and errors. @module telemetry
 */
import { request } from "node:http";
import { request as requestHttps } from "node:https";
import { URL } from "node:url";
import { hostname } from "node:os";
import { createHash, randomBytes } from "node:crypto";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface TelemetryConfig {
 /** OTLP collector endpoint (e.g. http://localhost:4318). When unset, telemetry is disabled. */
  endpoint?: string;
 /** Service name (default "codepilot"). */
  serviceName?: string;
 /** Resource attributes parsed from OTEL_RESOURCE_ATTRIBUTES. */
  resourceAttributes: Record<string, string>;
 /** Whether traces are enabled. */
  enabled: boolean;
}

/** Parse OTEL config: environment first, the config-file `telemetry` section
 * only when the env sets no endpoint. */
export function loadTelemetryConfig(
  env: NodeJS.ProcessEnv = process.env,
  fileConfig?: { enabled?: boolean; endpoint?: string },
): TelemetryConfig {
  const envEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT || env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  const exporter = env.OTEL_TRACES_EXPORTER ?? "otlp";
  // An env-set endpoint is an explicit opt-in the config file cannot veto
  // (OTEL_TRACES_EXPORTER=none remains the off-switch). The config file only
  // supplies an endpoint when the env has none; `enabled: false` gates it.
  const endpoint =
    envEndpoint ?? (fileConfig?.enabled === false ? undefined : fileConfig?.endpoint);
  const enabled = Boolean(endpoint) && exporter !== "none";
  const resourceAttributes = parseResourceAttributes(env.OTEL_RESOURCE_ATTRIBUTES);
  return {
    endpoint,
    serviceName: env.OTEL_SERVICE_NAME ?? "codepilot",
    resourceAttributes,
    enabled,
  };
}

function parseResourceAttributes(s?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!s) return out;
  for (const pair of s.split(",")) {
    const idx = pair.indexOf("=");
    if (idx > 0) {
      const key = pair.slice(0, idx).trim();
      const val = pair.slice(idx + 1).trim();
      if (key) out[key] = val;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Span model (minimal OTLP-compatible)
// ---------------------------------------------------------------------------

export type { Span } from "@codepilot/contracts/telemetry.js";
import type { Span } from "@codepilot/contracts/telemetry.js";
type SpanAttributeValue = string | number | boolean | string[] | number[] | boolean[];


// ---------------------------------------------------------------------------
// Tracer
// ---------------------------------------------------------------------------

/** Hard cap on in-memory span retention (active + buffered). Ring-evicts oldest. */
export const TELEMETRY_SPAN_HARD_CAP = 5_000;

export class Tracer {
  private config: TelemetryConfig;
  /** All recent spans by id — O(1) parent lookup. Insertion-ordered ring. */
  private readonly byId = new Map<string, Span>();
  /** Ended spans awaiting OTLP export (FIFO). */
  private pending: Span[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly maxBatchSize = 64;
  private readonly flushDelayMs = 5000;
  private readonly hardCap = TELEMETRY_SPAN_HARD_CAP;

  constructor(config?: TelemetryConfig) {
    this.config = config ?? loadTelemetryConfig();
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

 /** Start a new span. Returns the span; call `end(span)` when done. */
  startSpan(
    name: string,
    opts: {
      parentSpanId?: string;
      attributes?: Record<string, SpanAttributeValue>;
      kind?: number;
      /** Explicit OTLP-valid trace id. Child spans inherit through parentSpanId. */
      traceId?: string;
    } = {}
  ): Span {
    const explicitTraceId = opts.traceId && isValidTraceId(opts.traceId) ? opts.traceId : undefined;
    const traceId = explicitTraceId ?? (opts.parentSpanId
      ? this.byId.get(opts.parentSpanId)?.traceId ?? randomTraceId()
      : randomTraceId());
    const resourceAttrs: Record<string, string> = {
      "service.name": this.config.serviceName ?? "codepilot",
      "host.name": hostname(),
      ...this.config.resourceAttributes,
    };
    const span: Span = {
      traceId,
      spanId: randomSpanId(),
      parentSpanId: opts.parentSpanId,
      name,
      kind: opts.kind ?? 1,
      startTimeUnixNano: nowNano(),
      attributes: { ...opts.attributes },
      events: [],
      status: { code: 0 },
      resource: { attributes: resourceAttrs },
    };
    this.byId.set(span.spanId, span);
    this.enforceCap();
    return span;
  }

  /** Adopt a valid W3C remote parent into the local parent index. The anchor
   * is never exported; it exists so child spans started in this process keep
   * the caller's trace id and parent span id across a process boundary. */
  adoptRemoteParent(traceparent: string | undefined): Span | undefined {
    const parsed = parseTraceparent(traceparent);
    if (!parsed) return undefined;
    const anchor: Span = {
      traceId: parsed.traceId,
      spanId: parsed.parentSpanId,
      name: "codepilot.remote_parent",
      kind: 3,
      startTimeUnixNano: nowNano(),
      attributes: {},
      events: [],
      status: { code: 0 },
      resource: { attributes: {} },
    };
    this.byId.set(anchor.spanId, anchor);
    this.enforceCap();
    return anchor;
  }

 /** End a span and queue it for export. */
  end(span: Span): void {
    if (!this.config.enabled) return;
    span.endTimeUnixNano = nowNano();
    this.byId.set(span.spanId, span);
    this.pending.push(span);
    this.enforceCap();
    if (this.pending.length >= this.maxBatchSize) {
      void this.flush();
    } else if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => void this.flush(), this.flushDelayMs);
    }
  }

  /** Drop oldest entries once {@link hardCap} is exceeded (Map insertion order). */
  private enforceCap(): void {
    while (this.byId.size > this.hardCap) {
      const oldest = this.byId.keys().next().value;
      if (oldest === undefined) break;
      this.byId.delete(oldest);
    }
    while (this.pending.length > this.hardCap) {
      this.pending.shift();
    }
  }

 /** Record an error on a span (sets status to error + adds an exception event). */
  recordError(span: Span, err: Error): void {
    span.status = { code: 2, message: err.message };
    span.events.push({
      name: "exception",
      timeUnixNano: nowNano(),
      attributes: {
        "exception.type": err.name,
        "exception.message": err.message,
        "exception.stacktrace": err.stack ?? "",
      },
    });
  }

 /** Add a structured event to a span. */
  addEvent(span: Span, name: string, attributes?: Record<string, unknown>): void {
    span.events.push({ name, timeUnixNano: nowNano(), attributes });
  }

 /** Flush all buffered spans to the OTLP endpoint. */
  async flush(): Promise<void> {
    if (!this.config.enabled || !this.config.endpoint || this.pending.length === 0) return;
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    const batch = this.pending.splice(0, this.pending.length);
    const payload = buildOtlpRequest(batch);
    try {
      await exportOtlp(this.config.endpoint, payload);
    } catch {
 // Silently drop on export failure — telemetry must never break the session.
    }
  }

 /** For testing: get the count of buffered (unflushed) spans. */
  bufferedCount(): number {
    return this.pending.length;
  }

  /** For testing: retained span map size (active + recently ended, ≤ hard cap). */
  retainedCount(): number {
    return this.byId.size;
  }
}

// ---------------------------------------------------------------------------
// OTLP/HTTP-JSON export
// ---------------------------------------------------------------------------

function buildOtlpRequest(spans: Span[]): unknown {
  return {
    resourceSpans: [
      {
        resource: { attributes: attrsToObject(spans[0]?.resource.attributes ?? {}) },
        scopeSpans: [
          {
            scope: { name: "codepilot" },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              parentSpanId: s.parentSpanId,
              name: s.name,
              kind: s.kind,
              startTimeUnixNano: s.startTimeUnixNano,
              endTimeUnixNano: s.endTimeUnixNano ?? s.startTimeUnixNano,
              attributes: attrsToObject(s.attributes),
              events: s.events.map((e) => ({
                name: e.name,
                timeUnixNano: e.timeUnixNano,
                attributes: e.attributes ? attrsToObject(e.attributes) : [],
              })),
              status: s.status,
            })),
          },
        ],
      },
    ],
  };
}

function attrScalar(value: unknown): unknown {
  return typeof value === "string"
    ? { stringValue: value }
    : typeof value === "number"
      ? Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value }
      : { boolValue: value };
}

function attrsToObject(attrs: Record<string, unknown>): unknown[] {
  return Object.entries(attrs).map(([key, value]) => ({
    key,
    value: Array.isArray(value) ? { arrayValue: { values: value.map(attrScalar) } } : attrScalar(value),
  }));
}

function exportOtlp(endpoint: string, payload: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    const url = new URL("/v1/traces", endpoint);
    const body = JSON.stringify(payload);
    const isHttps = url.protocol === "https:";
    const req = isHttps
      ? requestHttps(url, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } })
      : request(url, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } });
    req.on("response", (res) => {
      res.resume(); // drain
      if ((res.statusCode ?? 0) < 300) resolve();
      else reject(new Error(`OTLP export failed: ${res.statusCode}`));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// ID + time helpers
// ---------------------------------------------------------------------------

function isValidTraceId(value: string): boolean {
  return /^[0-9a-f]{32}$/.test(value) && value !== "0".repeat(32);
}

function isValidSpanId(value: string): boolean {
  return /^[0-9a-f]{16}$/.test(value) && value !== "0".repeat(16);
}

/** Deterministic OTLP-valid trace id for one logical session turn. The
 * human-readable form stays in `codepilot.turn_id`; the wire id remains a
 * standards-compliant 128-bit hex value. */
export function traceIdForTurn(sessionId: string, turnSeq: number): string {
  return createHash("sha256").update(`codepilot-turn\0${sessionId}\0${turnSeq}`).digest("hex").slice(0, 32);
}

export function parseTraceparent(value: string | undefined): { traceId: string; parentSpanId: string } | undefined {
  if (!value) return undefined;
  const parts = value.split("-");
  if (parts.length !== 4 || parts[0] !== "00") return undefined;
  const [, traceId, parentSpanId, flags] = parts;
  if (!isValidTraceId(traceId!) || !isValidSpanId(parentSpanId!) || !/^[0-9a-f]{2}$/.test(flags!)) return undefined;
  return { traceId: traceId!, parentSpanId: parentSpanId! };
}

export function formatTraceparent(span: Span): string {
  return `00-${span.traceId}-${span.spanId}-01`;
}

function randomTraceId(): string {
  return randomHex(16);
}

function randomSpanId(): string {
  return randomHex(8);
}

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

function nowNano(): string {
  return String(BigInt(Date.now()) * 1_000_000n);
}

// ---------------------------------------------------------------------------
// Singleton (lazy)
// ---------------------------------------------------------------------------

let _tracer: Tracer | null = null;
let _exitHookRegistered = false;

/** Register a one-time `beforeExit` hook that flushes the global tracer's
 * buffered spans, so a fast process exit never drops the last batch (the
 * buffer flushes at ~64 spans or every 5s otherwise). Best-effort: a flush
 * failure is swallowed — telemetry must never break shutdown. */
function registerExitFlush(): void {
  if (_exitHookRegistered) return;
  _exitHookRegistered = true;
  process.on("beforeExit", () => {
    void _tracer?.flush().catch(() => undefined);
  });
}

/** Get the global tracer (lazily initialized from env). */
export function getTracer(): Tracer {
  if (!_tracer) {
    _tracer = new Tracer();
    if (_tracer.enabled) registerExitFlush();
  }
  return _tracer;
}

/** Replace the global tracer (for testing). */
export function setTracer(t: Tracer | null): void {
  _tracer = t;
}

/** Activate the global tracer from the merged env + config-file telemetry
 * settings. Called once session config is known; a no-op when disabled. */
export function initTelemetry(fileConfig?: { enabled?: boolean; endpoint?: string }): void {
  const tracer = new Tracer(loadTelemetryConfig(process.env, fileConfig));
  if (tracer.enabled) {
    setTracer(tracer);
    registerExitFlush();
  }
}

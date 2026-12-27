/**
 * Self-implemented OTLP/HTTP-JSON metrics — the meter half of telemetry,
 * mirroring the tracer's discipline: no heavy OTel dependency, no-op when no
 * endpoint is configured, batched flush, export failure never breaks the
 * session. Instruments are process-global accumulators; the OTLP export is
 * the bolt-on. Local consumption (`codepilot stats`) derives from the durable
 * session transcripts instead — the projection in metricsProjection.ts feeds
 * both, so live counts and retroactive counts cannot diverge.
 */

import { otlpAttributes, postOtlpJson } from "./otlp.js";
import { hostname } from "node:os";

export interface MeterConfig {
  /** OTLP/HTTP base endpoint. Metrics go to `/v1/metrics` under it. */
  endpoint?: string | undefined;
  serviceName?: string | undefined;
  /** Extra resource attributes stamped on every export. */
  resourceAttributes?: Record<string, string> | undefined;
  /** Explicit kill switch independent of endpoint presence. */
  enabled?: boolean | undefined;
}

/** Load meter config from the same env family as the tracer. */
export function loadMeterConfig(env: Record<string, string | undefined> = process.env): MeterConfig & { enabled: boolean } {
  const endpoint = env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?.trim() || env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const exporter = env.OTEL_METRICS_EXPORTER ?? "otlp";
  return {
    endpoint,
    enabled: Boolean(endpoint) && exporter !== "none",
    serviceName: env.OTEL_SERVICE_NAME,
  };
}

type Attrs = Record<string, string | number | boolean>;

/** Canonical attribute key — insertion-ordered pairs, so identical attribute
 * sets collapse onto one series regardless of object construction order. */
function seriesKey(name: string, attrs: Attrs | undefined): string {
  if (!attrs) return name;
  const pairs = Object.entries(attrs).sort(([a], [b]) => (a < b ? -1 : 1));
  return `${name}${pairs.map(([k, v]) => `${k}=${String(v)}`).join("")}`;
}

interface CounterSeries {
  kind: "counter";
  name: string;
  attrs?: Attrs | undefined;
  value: number;
}

interface HistogramSeries {
  kind: "histogram";
  name: string;
  attrs?: Attrs | undefined;
  count: number;
  sum: number;
  /** Fixed bucket upper bounds — tight enough for tool latency without a
   * configurable bucket layout dependency. */
  buckets: number[];
  counts: number[];
}

const DEFAULT_BUCKETS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];

export class Meter {
  private config: MeterConfig & { enabled: boolean };
  private readonly series = new Map<string, CounterSeries | HistogramSeries>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly flushDelayMs = 10_000;
  private readonly startTimeNano = nowNano();
  private dirty = false;

  constructor(config?: MeterConfig & { enabled?: boolean | undefined }) {
    const loaded = loadMeterConfig();
    this.config = {
      ...loaded,
      ...(config ?? {}),
      enabled: config?.enabled ?? loaded.enabled,
    };
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  /** Increment a counter. Attribute cardinality is the caller's discipline —
   * tool names and event kinds are bounded; raw paths/inputs never belong. */
  inc(name: string, amount = 1, attrs?: Attrs): void {
    const key = seriesKey(name, attrs);
    let s = this.series.get(key);
    if (!s) {
      s = { kind: "counter", name, attrs, value: 0 };
      this.series.set(key, s);
    }
    if (s.kind !== "counter") return;
    s.value += amount;
    this.markDirty();
  }

  /** Record one histogram observation (milliseconds unless the name says
   * otherwise). */
  record(name: string, value: number, attrs?: Attrs): void {
    const key = seriesKey(name, attrs);
    let s = this.series.get(key);
    if (!s) {
      s = {
        kind: "histogram",
        name,
        attrs,
        count: 0,
        sum: 0,
        buckets: DEFAULT_BUCKETS_MS,
        counts: DEFAULT_BUCKETS_MS.map(() => 0),
      };
      this.series.set(key, s);
    }
    if (s.kind !== "histogram") return;
    s.count += 1;
    s.sum += value;
    for (let i = 0; i < s.buckets.length; i++) {
      if (value <= s.buckets[i]!) s.counts[i]! += 1;
    }
    this.markDirty();
  }

  /** Point-in-time snapshot for local consumers and tests — the same numbers
   * the next OTLP flush would carry. */
  snapshot(): {
    counters: Record<string, number>;
    histograms: Record<string, { count: number; sum: number }>;
  } {
    const counters: Record<string, number> = {};
    const histograms: Record<string, { count: number; sum: number }> = {};
    for (const s of this.series.values()) {
      const label = s.attrs ? `${s.name}${formatAttrs(s.attrs)}` : s.name;
      if (s.kind === "counter") counters[label] = s.value;
      else histograms[label] = { count: s.count, sum: s.sum };
    }
    return { counters, histograms };
  }

  private markDirty(): void {
    this.dirty = true;
    if (!this.config.enabled || this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.flushDelayMs);
    this.flushTimer.unref?.();
  }

  /** Export pending series. Cumulative temporality — counters never reset,
   * matching the process-lifetime ledger semantics. */
  async flush(): Promise<void> {
    if (!this.config.enabled || !this.config.endpoint || !this.dirty) return;
    this.dirty = false;
    try {
      await postOtlpJson(this.config.endpoint, "/v1/metrics", this.buildRequest(), "OTLP metrics export");
    } catch {
      // Silently drop on export failure — telemetry must never break the session.
    }
  }

  private buildRequest(): unknown {
    const now = nowNano();
    const metrics: unknown[] = [];
    // Group series by instrument name: one metric entry per name, one data
    // point per attribute set — the OTLP shape collectors expect.
    const byName = new Map<string, (CounterSeries | HistogramSeries)[]>();
    for (const s of this.series.values()) {
      const list = byName.get(s.name) ?? [];
      list.push(s);
      byName.set(s.name, list);
    }
    for (const [name, list] of byName) {
      if (list[0]?.kind === "counter") {
        metrics.push({
          name,
          sum: {
            aggregationTemporality: 2, // cumulative
            isMonotonic: true,
            dataPoints: list.map((s) => ({
              attributes: otlpAttributes((s as CounterSeries).attrs ?? {}),
              startTimeUnixNano: this.startTimeNano,
              timeUnixNano: now,
              asInt: String((s as CounterSeries).value),
            })),
          },
        });
      } else {
        metrics.push({
          name,
          histogram: {
            aggregationTemporality: 2,
            dataPoints: list.map((s) => {
              const h = s as HistogramSeries;
              return {
                attributes: otlpAttributes(h.attrs ?? {}),
                startTimeUnixNano: this.startTimeNano,
                timeUnixNano: now,
                count: String(h.count),
                sum: h.sum,
                explicitBounds: h.buckets,
                bucketCounts: [...h.counts.map(String), "0"],
              };
            }),
          },
        });
      }
    }
    return {
      resourceMetrics: [
        {
          resource: {
            attributes: otlpAttributes({
              "service.name": this.config.serviceName ?? "codepilot",
              "host.name": hostname(),
              ...this.config.resourceAttributes,
            }),
          },
          scopeMetrics: [{ scope: { name: "codepilot" }, metrics }],
        },
      ],
    };
  }
}

function formatAttrs(attrs: Attrs): string {
  const pairs = Object.entries(attrs).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${pairs.map(([k, v]) => `${k}="${String(v)}"`).join(",")}}`;
}

function nowNano(): string {
  return (BigInt(Date.now()) * 1_000_000n).toString();
}

// Process-global meter — same shape as getTracer/setTracer: the session
// wiring projects onto whatever meter is installed, tests substitute their own.
let globalMeter: Meter | null = null;

export function getMeter(): Meter {
  if (!globalMeter) globalMeter = new Meter();
  return globalMeter;
}

export function setMeter(m: Meter | null): void {
  globalMeter = m;
}

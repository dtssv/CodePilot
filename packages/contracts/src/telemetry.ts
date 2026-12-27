/** Wire shape of one telemetry span (OTLP-shaped export payload). The
 * canonical definition lives in contracts so kernel-level interfaces can
 * carry spans without a type-level dependency on the tracer implementation. */
export interface Span {
  traceId: string;
  spanId: string;
  parentSpanId?: string | undefined;
  name: string;
  kind: number; // 0=unspecified, 1=internal, 2=server, 3=client
  startTimeUnixNano: string;
  endTimeUnixNano?: string | undefined;
  attributes: Record<string, string | number | boolean | string[] | number[] | boolean[]>;
  events: Array<{
    name: string;
    timeUnixNano: string;
    attributes?: Record<string, unknown> | undefined;
  }>;
  status: { code: number; message?: string | undefined }; // 0=unset, 1=ok, 2=error
  /** The service.resource for this span. */
  resource: { attributes: Record<string, string> };
}

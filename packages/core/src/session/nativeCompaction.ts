import type { Event } from "@codepilot/contracts/events.js";
import { emitCompactionDiagnostic } from "./compactionDiagnostics.js";

interface NativeCompactionHost {
  events: Event[];
  nativeCompactionWindow?: { coversMessages: number; items: unknown[] } | null;
  notify(e: Event): void;
  persistEvent?(e: Event): Promise<void>;
}

/** Adopt a server-side compaction window when its shape is trustworthy.
 * Adoption is only a cache-cost optimization: malformed provider items are
 * ignored, but never silently, because silent drops make native compaction
 * look configured while every request still pays the uncompacted prefix. */
export function adoptNativeCompactionWindow(
  host: NativeCompactionHost,
  item: Record<string, unknown>,
  coverage: number,
): boolean {
  const window = Array.isArray(item.messages) ? item.messages : undefined;
  if (!window || window.length === 0 || coverage <= 0) {
    emitCompactionDiagnostic(host, {
      trigger: "native",
      phase: "adoption",
      implementation: "provider-native",
      reason: "provider-native compaction window missing messages or coverage; adoption skipped",
      cachePreserved: true,
    });
    return false;
  }
  host.nativeCompactionWindow = { coversMessages: coverage, items: window };
  emitCompactionDiagnostic(host, {
    trigger: "native",
    phase: "adoption",
    implementation: "provider-native",
    reason: `provider-native compaction window adopted for ${coverage} sent message(s)`,
    cachePreserved: true,
  });
  return true;
}

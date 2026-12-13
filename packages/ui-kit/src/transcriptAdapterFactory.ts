/** Adapter assembly for host transcript projections. Hosts provide only the
 * enriched message/tool materializers plus the plain-row profile. */

import { transcriptSkeletonFromRowShape, type TranscriptRowShape } from "./transcriptRowShape.js";
import type {
  TranscriptProjectionAdapter,
  TranscriptProjectionPolicy,
  TranscriptRowSkeleton,
  SkeletonRowContext,
} from "./transcriptProjectionTypes.js";

export interface TranscriptProjectionAdapterHooks<R, P = undefined> {
  policy: TranscriptProjectionPolicy;
  materializeMessage(
    skeleton: Extract<TranscriptRowSkeleton, { kind: "message" }>,
    context: SkeletonRowContext<P, R>,
  ): R | undefined;
  materializeTool(
    skeleton: Extract<TranscriptRowSkeleton, { kind: "tool" }>,
    context: SkeletonRowContext<P, R>,
  ): R | undefined;
  materializePlain(skeleton: TranscriptRowSkeleton, at: number): R | undefined;
}

export function createTranscriptProjectionAdapter<R, P = undefined>(
  hooks: TranscriptProjectionAdapterHooks<R, P>,
): TranscriptProjectionAdapter<R, P> {
  return {
    policy: hooks.policy,
    toSkeleton(row) {
      return transcriptSkeletonFromRowShape(row as unknown as TranscriptRowShape);
    },
    fromSkeleton(skeleton, context) {
      switch (skeleton.kind) {
        case "message": return hooks.materializeMessage(skeleton, context);
        case "tool": return hooks.materializeTool(skeleton, context);
        default: return hooks.materializePlain(skeleton, context.at);
      }
    },
  };
}

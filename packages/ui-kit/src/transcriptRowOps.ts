/** Row-array mechanics shared by the transcript projection engine. */

import type { ImageAttachment } from "@codepilot/contracts";
import type {
  SkeletonRowContext,
  TranscriptProjectionAdapter,
  TranscriptRowSkeleton,
  ToolSkeleton,
} from "./transcriptProjectionTypes.js";

export function isTransientRateLimitMessage(message: string): boolean {
  return /\b429\b|\b529\b|rate.?limit|too many requests|overloaded|sustaining heavy rate-limiting|tokens?\s*limit|quota.?exceed|访问限制|tpm/i.test(
    message,
  );
}

/** Remove retry/rate-limit banners using the host's scrollback capability. */
export function clearTransientProjectionRows<R, P>(
  rows: R[],
  adapter: TranscriptProjectionAdapter<R, P>,
): R[] {
  const transient = (row: R): boolean => {
    const skeleton = adapter.toSkeleton(row);
    if (skeleton?.kind === "retry") return true;
    return (
      skeleton?.kind === "error" &&
      skeleton.recoverable &&
      isTransientRateLimitMessage(skeleton.message)
    );
  };
  if (adapter.policy.cleanupTransient === "everywhere") {
    const next = rows.filter((row) => !transient(row));
    return next.length === rows.length ? rows : next;
  }
  let end = rows.length;
  while (end > 0 && transient(rows[end - 1]!)) end--;
  return end === rows.length ? rows : rows.slice(0, end);
}

export function appendRow<R>(rows: R[], row: R, replay: boolean): R[] {
  if (replay) {
    rows.push(row);
    return rows;
  }
  return [...rows, row];
}

export function appendSkeleton<R, P>(
  rows: R[],
  skeleton: TranscriptRowSkeleton,
  adapter: TranscriptProjectionAdapter<R, P>,
  context: SkeletonRowContext<P, R>,
  at = context.at,
): R[] {
  const row = adapter.fromSkeleton(skeleton, { ...context, at, previous: undefined });
  return row === undefined ? rows : appendRow(rows, row, context.replay);
}

export function writeSkeleton<R, P>(
  rows: R[],
  index: number,
  skeleton: TranscriptRowSkeleton,
  adapter: TranscriptProjectionAdapter<R, P>,
  context: SkeletonRowContext<P, R>,
  at = context.at,
): R[] {
  const previous = rows[index];
  if (previous === undefined) return rows;
  const row = adapter.fromSkeleton(skeleton, { ...context, at, previous });
  if (row === undefined) return rows;
  if (context.replay) {
    rows[index] = row;
    return rows;
  }
  const next = rows.slice();
  next[index] = row;
  return next;
}

export function prepareRows<R, P>(
  rows: R[],
  adapter: TranscriptProjectionAdapter<R, P>,
  replay: boolean,
): R[] {
  return replay ? rows : clearTransientProjectionRows(rows, adapter);
}

export function skeletonAt<R, P>(
  rows: R[],
  index: number,
  adapter: TranscriptProjectionAdapter<R, P>,
): TranscriptRowSkeleton | undefined {
  const row = rows[index];
  return row === undefined ? undefined : adapter.toSkeleton(row);
}

export function findLastSkeletonIndex<R, P>(
  rows: R[],
  adapter: TranscriptProjectionAdapter<R, P>,
  predicate: (skeleton: TranscriptRowSkeleton) => boolean,
): number {
  for (let i = rows.length - 1; i >= 0; i--) {
    const skeleton = skeletonAt(rows, i, adapter);
    if (skeleton && predicate(skeleton)) return i;
  }
  return -1;
}

export function findLastToolIndex<R, P>(
  rows: R[],
  id: string,
  adapter: TranscriptProjectionAdapter<R, P>,
): number {
  return findLastSkeletonIndex(rows, adapter, (skeleton) =>
    skeleton.kind === "tool" && skeleton.tool.id === id,
  );
}

export function findLastMessageIndex<R, P>(
  rows: R[],
  id: string,
  adapter: TranscriptProjectionAdapter<R, P>,
): number {
  for (let i = rows.length - 1; i >= 0; i--) {
    const skeleton = skeletonAt(rows, i, adapter);
    if (skeleton?.kind === "message" && skeleton.message.id === id) return i;
  }
  return -1;
}

export function finishToolSkeleton(
  tool: ToolSkeleton,
  result: {
    content: string;
    isError?: boolean;
    artifactRef?: string;
    images?: ImageAttachment[];
  },
  at: number,
): ToolSkeleton {
  return {
    ...tool,
    status: result.isError ? "error" : "ok",
    result: result.content,
    artifactRef: result.artifactRef,
    images: result.images,
    liveOutput: undefined,
    finishedAt: at,
  };
}

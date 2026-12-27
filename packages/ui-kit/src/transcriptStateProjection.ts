/** State-level composition of the flat transcript projection engine. */

import type { Event } from "@codepilot/contracts";
import { applyProjectionStateEffect, formatProjectionNotice, type ProjectionEffectCarrier, type ProjectionNoticeCopy } from "./transcriptHost.js";
import { projectTranscriptEvent } from "./transcriptProjection.js";
import type { ProjectTranscriptOptions, TranscriptProjectionAdapter, TranscriptProjectionResult } from "./transcriptProjectionTypes.js";

/** Project one event into a host state carrying common transcript fields.
 * Returns `undefined` for event types outside the flat-row projection (hosts
 * either handle those themselves or deliberately ignore future events). */
export function projectTranscriptIntoState<
  R,
  P,
  S extends ProjectionEffectCarrier & {
    rows: R[];
    notice?: string | undefined;
  },
>(
  state: S,
  event: Event,
  adapter: TranscriptProjectionAdapter<R, P>,
  noticeCopy: ProjectionNoticeCopy,
  options: ProjectTranscriptOptions<P> = {},
):
  | {
      state: S;
      projection: Extract<TranscriptProjectionResult<R>, { handled: true }>;
    }
  | undefined {
  const projection = projectTranscriptEvent(state.rows, event, adapter, options);
  if (!projection.handled) return undefined;
  let next = { ...state, rows: projection.rows };
  next = applyProjectionStateEffect(next, projection.effect);
  // History replay rebuilds rows; toast copy is for live arrivals only.
  // Replaying a session would otherwise re-surface every past system_notice
  // (and mode/model banners) as a fresh notification.
  if (options.replay !== true) {
    const notice = formatProjectionNotice(projection.notice, noticeCopy);
    if (notice !== undefined) next.notice = notice;
  }
  return { state: next, projection };
}

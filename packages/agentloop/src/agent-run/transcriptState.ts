// One run's transcript state: the persisted prefix, this run's produced
// output, and the events mid-turn compaction folded away.
//
// Mutation discipline: the three arrays are never destructively mutated —
// every transition replaces them with structure-shared successors, so a value
// captured before a transition keeps its content (a pre-compaction reference
// still sees the pre-compaction events). The single sanctioned exception is
// `append`: while a step is actively producing, events push onto the live
// produced array. Transitions only happen between production phases, so no
// consumer ever observes a torn snapshot.

import type { Event } from "@codepilot/contracts/events.js";

interface TranscriptSnapshot {
  readonly history: readonly Event[];
  readonly produced: readonly Event[];
  readonly evicted: readonly Event[];
}

export class RunTranscriptState {
  private _history: Event[];
  private _produced: Event[];
  private _evicted: Event[];

  private constructor(history: Event[], produced: Event[], evicted: Event[]) {
    this._history = history;
    this._produced = produced;
    this._evicted = evicted;
  }

  /** Detach from the host's live transcript array: hosts append every run
   * event into their own log, and without the copy those events would appear
   * in both the history prefix and this run's increment. */
  static init(persistedHistory: readonly Event[]): RunTranscriptState {
    return new RunTranscriptState(persistedHistory.slice(), [], []);
  }

  get history(): readonly Event[] {
    return this._history;
  }

  get produced(): readonly Event[] {
    return this._produced;
  }

  get evicted(): readonly Event[] {
    return this._evicted;
  }

  snapshot(): TranscriptSnapshot {
    return {
      history: this._history,
      produced: this._produced,
      evicted: this._evicted,
    };
  }

  append(e: Event): void {
    this._produced.push(e);
  }

  /** Compaction covering the live transcript: the compacted result becomes
   * the history prefix, the produced-so-far content (already folded into it)
   * moves to the eviction record, and the send-view increment restarts. */
  applyCompaction(compactedHistory: Event[]): void {
    this._evicted = [...this._evicted, ...this._produced];
    this._produced = [];
    this._history = compactedHistory;
  }

  /** History replacement that keeps the produced increment: overflow-shrink
   * compaction midway through an attempt, where the sealed partial output of
   * the run must stay in the send view. */
  replaceHistory(next: Event[]): void {
    this._history = next;
  }

  /** Drop a discarded attempt's partial output by successor array, never by
   * splice: consumers holding the pre-drop value keep a coherent picture of
   * what the attempt actually streamed. */
  dropProduced(pred: (e: Event) => boolean): void {
    this._produced = this._produced.filter((e) => !pred(e));
  }
}

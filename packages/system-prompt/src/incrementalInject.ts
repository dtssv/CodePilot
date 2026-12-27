// Incremental volatile-injection log helpers. Session prompt-rebuild channels
// (runtime, plan, session notes, relevant memories, ...) are hashed and
// persisted as `context_injection` events. The agent loop's `<progress>`
// tool-call ledger is intentionally a separate per-step transient
// `<runtime_context>` event (`buildLiveContext`): it changes between provider
// steps inside one turn and is regenerated from the event log, not stored as
// a session prompt-injection channel.

import { createHash } from "node:crypto";

export interface VolatileInjectionSection {
  name: string;
  text: string;
}

export interface VolatileInjectionDelta {
  channel: string;
  hash: string;
  text: string;
}

export function hashVolatileText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Channels whose rendered text changed since `previous`. Unchanged channels
 * produce no delta, so a no-op step appends 0 bytes. */
export function diffVolatileInjections(previous: ReadonlyMap<string, string>, sections: readonly VolatileInjectionSection[]): VolatileInjectionDelta[] {
  const deltas: VolatileInjectionDelta[] = [];
  const seen = new Set<string>();
  for (const section of sections) {
    seen.add(section.name);
    const hash = hashVolatileText(section.text);
    if (previous.get(section.name) === hash) continue;
    deltas.push({ channel: section.name, hash, text: section.text });
  }
  const emptyHash = hashVolatileText("");
  for (const [channel, hash] of previous) {
    if (seen.has(channel) || hash === emptyHash) continue;
    deltas.push({ channel, hash: emptyHash, text: "" });
  }
  return deltas;
}

export function latestInjectionHashes(
  events: ReadonlyArray<{
    type: string;
    channel?: string | undefined;
    hash?: string | undefined;
  }>,
): Map<string, string> {
  const latest = new Map<string, string>();
  for (const event of events) {
    if (event.type !== "context_injection") continue;
    if (typeof event.channel !== "string" || typeof event.hash !== "string") continue;
    latest.set(event.channel, event.hash);
  }
  return latest;
}

/** Reconstruct the volatile tail from the latest injection per channel, in
 * first-seen channel order so resume and fork render the same bytes. */
export function renderInjectedVolatile(
  events: ReadonlyArray<{
    type: string;
    channel?: string | undefined;
    text?: string | undefined;
  }>,
): string {
  const order: string[] = [];
  const latest = new Map<string, string>();
  for (const event of events) {
    if (event.type !== "context_injection") continue;
    if (typeof event.channel !== "string" || typeof event.text !== "string") continue;
    if (!latest.has(event.channel)) order.push(event.channel);
    latest.set(event.channel, event.text);
  }
  return order
    .map((channel) => latest.get(channel)!)
    .filter((text) => text.length > 0)
    .join("\n\n");
}

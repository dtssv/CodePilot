// Host-state contracts for the store pipelines. The session object satisfies
// them structurally; the store never imports the session layer. Fields are
// grouped by who mutates them: chain state is store-mutated (write pipeline
// advances the node sequence, leaf head, link head and the write-serialization
// machinery), identity and injected services are caller-owned.

import type { Event } from "@codepilot/contracts/events.js";
import type { ForkOrigin } from "@codepilot/contracts/session.js";
import type { BoundedSinkQueue } from "./sink.js";

/** Structural minimum of the content-addressed artifact store the write
 * pipeline offloads into. Declared here so the store never imports the tools
 * layer; the real ArtifactStore satisfies it structurally. */
type ArtifactStoreLike = {
  write(content: string | Uint8Array, hint?: string): Promise<string>;
  read(ref: string): Promise<string>;
  size(ref: string): Promise<number | null>;
};

export interface StoreWriteHostPart1 {
  id: string;
  cwd: string;
  coreVersion: string;
  readOnly: boolean;
  forkedFrom?: ForkOrigin | undefined;
  gitBranchCache: string | undefined;
  setGitBranchCache(value: string | undefined): void;
  persisted: readonly Event[];
  allPersisted?: readonly Event[] | undefined;
  appendPersisted(event: Event): void;
  removePersistedEvent(event: Event): void;
  appendAllPersisted(event: Event): void;
  appendEvent(event: Event): void;
  treeLeafNodeId?: string | undefined;
  setTreeLeafNodeId(value: string | undefined): void;
  nodeSeq?: number | undefined;
  setNodeSeq(value: number): void;
  lastPersistedLinkId: string | undefined;
  setLastPersistedLinkId(value: string | undefined): void;
}

export interface StoreWriteHostPart2 {
  _persistQueue?: Promise<void> | undefined;
  _insertionGate?: Promise<void> | undefined;
  _deferredLines?: string[] | undefined;
  _flushClaimed?: boolean | undefined;
  _materialized?: boolean | undefined;
  /** Set when a failed append could not be truncated back; further writes refuse. */
  _persistHalted?: boolean | undefined;
  /** True once the halt has been reported on the event stream. */
  _persistHaltReported?: boolean | undefined;
  artifacts: ArtifactStoreLike;
  eventSink: BoundedSinkQueue | undefined;
  events: readonly Event[];
  notify(e: Event): void;
}

export type StoreWriteHost = StoreWriteHostPart1 & StoreWriteHostPart2;

export type StoreReadHost = {
  id: string;
  readOnly: boolean;
  tornTailRepairs: number;
  setTornTailRepairs(value: number): void;
  artifacts: ArtifactStoreLike;
};

export type ImageStoreHost = {
  id: string;
  artifacts: ArtifactStoreLike;
};

export type ContentReplacementHost = ImageStoreHost & {
  events: readonly Event[];
  appendEvent(e: Event): void;
  notify(e: Event): void;
};

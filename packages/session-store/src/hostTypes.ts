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

export type StoreWriteHost = {
  id: string;
  cwd: string;
  coreVersion: string;
  readOnly: boolean;
  forkedFrom?: ForkOrigin;
  gitBranchCache: string | undefined;
  persisted: Event[];
  allPersisted?: Event[];
  treeLeafNodeId?: string;
  nodeSeq?: number;
  lastPersistedLinkId: string | undefined;
  _persistQueue?: Promise<void>;
  _insertionGate?: Promise<void>;
  _deferredLines?: string[];
  _flushClaimed?: boolean;
  _materialized?: boolean;
  artifacts: ArtifactStoreLike;
  eventSink: BoundedSinkQueue | undefined;
  events: Event[];
  notify(e: Event): void;
};

export type StoreReadHost = {
  id: string;
  readOnly: boolean;
  tornTailRepairs: number;
  artifacts: ArtifactStoreLike;
};

export type ImageStoreHost = {
  id: string;
  artifacts: ArtifactStoreLike;
};

export type ContentReplacementHost = ImageStoreHost & {
  events: Event[];
  notify(e: Event): void;
};

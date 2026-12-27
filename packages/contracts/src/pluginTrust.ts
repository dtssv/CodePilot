// Plugin trust gate contract: decides whether a plugin's current content hash
// matches the recorded approval. Leaf module — pure type vocabulary.

export interface PluginTrustGate {
  isTrusted(name: string, currentHash: string): boolean;
  /** The recorded hash, or null when never approved. */
  recorded?(name: string): string | null | undefined;
}

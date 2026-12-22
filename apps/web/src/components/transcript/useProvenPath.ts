import { useContext, useEffect, useState } from "react";

import { ResolvePathContext } from "./contexts.js";

export type ProvenPath =
  /** The oracle is still checking — render conservatively (plain). */
  | { state: "pending" }
  /** Proven to exist; open THIS resolved path, not the original string. */
  | { state: "proven"; path: string }
  /** Proven nonexistent or unresolvable — never render the affordance. */
  | { state: "missing" }
  /** This host has no resolve oracle; the caller picks its fallback. */
  | { state: "no-oracle" };

/** Gate a path affordance on the resolve oracle's verdict, so a rendered
 * link cannot lead to ENOENT. Shared by every surface that turns a referenced
 * path into a preview link. */
export function useProvenPath(rawPath: string): ProvenPath {
  const resolve = useContext(ResolvePathContext);
  const [proven, setProven] = useState<ProvenPath>(resolve ? { state: "pending" } : { state: "no-oracle" });
  useEffect(() => {
    if (!resolve) {
      setProven({ state: "no-oracle" });
      return;
    }
    let live = true;
    setProven({ state: "pending" });
    void resolve(rawPath).then((r) => {
      if (!live) return;
      setProven(r?.exists ? { state: "proven", path: r.path } : { state: "missing" });
    });
    return () => {
      live = false;
    };
  }, [resolve, rawPath]);
  return proven;
}

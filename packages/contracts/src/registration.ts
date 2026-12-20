// Unified teardown contract for dynamic registrations. Every extension point
// that accepts runtime registrations (tools, provider extensions, hooks,
// skills, MCP servers) returns this handle so teardown semantics cannot drift
// per site: the registration is reversible, the reverse is idempotent, and
// interleavings with reload or direct removal have defined outcomes.

/** Handle owning exactly one registration's teardown.
 *
 * Contract:
 * - `dispose()` runs the teardown **at most once**. Concurrent and repeated
 *   calls are defined no-ops; when teardown is async they share the single
 *   in-flight promise rather than racing a second run.
 * - A teardown fault (sync throw or async rejection) surfaces to the first
 *   disposer but the handle is still disposed — a fault never causes a retry,
 *   because partial teardown repeated is worse than partial teardown once.
 * - `disposed` becomes true synchronously with the first dispose() call, so
 *   ordering-sensitive callers can observe state without awaiting.
 */
export interface RegistrationHandle {
  readonly disposed: boolean;
  dispose(): void | Promise<void>;
}

/** Create a handle enforcing the at-most-once/shared-in-flight contract
 * around one teardown callback. */
export function createRegistrationHandle(
  teardown: () => void | Promise<void>,
): RegistrationHandle {
  let state: "active" | "disposed" = "active";
  let inFlight: Promise<void> | undefined;
  return {
    get disposed() {
      return state === "disposed";
    },
    dispose(): void | Promise<void> {
      if (state === "disposed") return inFlight;
      state = "disposed";
      let result: void | Promise<void>;
      try {
        result = teardown();
      } catch (err) {
        // Sync fault: the teardown ran (even if badly) and never runs again.
        // The first disposer sees the throw; later disposers get a no-op.
        inFlight = Promise.resolve();
        throw err;
      }
      if (result instanceof Promise) {
        inFlight = result;
        // Concurrent disposers share this exact promise — including its
        // rejection, which is correct: they co-initiated the teardown. Once
        // the run settles, late disposers must not inherit a failure they had
        // no part in, so the memoized reference swaps to a resolved sentinel.
        // The handler chain also keeps the rejection from ever going
        // unhandled when the first disposer does not await.
        result.then(
          () => {
            inFlight = Promise.resolve();
          },
          () => {
            inFlight = Promise.resolve();
          },
        );
        return result;
      }
      inFlight = Promise.resolve();
      return undefined;
    },
  };
}

/** Group the handles of one resolution era (a plugin runtime instance, an
 * MCP server generation, a hook engine incarnation) so teardown is
 * era-scoped: revoking the set disposes everything the era registered, and
 * admissions after revocation are refused — the defined behavior for a
 * stashed registrar firing after its era ended.
 *
 * Fault isolation: one handle's throwing or rejecting teardown never strands
 * the rest and never propagates — era teardown is best-effort comprehensive,
 * and observation of a faulty teardown is that teardown's own job. */
export interface RegistrationSet {
  readonly revoked: boolean;
  /** Admissions after revocation are refused (`false`); the caller must not
   * proceed with the registration the handle would have owned. */
  add(handle: RegistrationHandle): boolean;
  /** Revoke the era and dispose every admitted handle. Runs at most once;
   * the returned promise settles only after all async teardowns complete. */
  revokeAndDispose(): void | Promise<void>;
  readonly size: number;
}

export function createRegistrationSet(): RegistrationSet {
  const handles: RegistrationHandle[] = [];
  let revoked = false;
  let ran = false;
  return {
    get revoked() {
      return revoked;
    },
    get size() {
      return handles.length;
    },
    add(handle: RegistrationHandle): boolean {
      if (revoked) return false;
      handles.push(handle);
      return true;
    },
    revokeAndDispose(): void | Promise<void> {
      if (ran) return undefined;
      ran = true;
      revoked = true;
      const pending: Promise<unknown>[] = [];
      for (const handle of handles) {
        try {
          const r = handle.dispose();
          if (r instanceof Promise) {
            // Isolation, not observation: a rejecting teardown must not turn
            // the era teardown itself into a rejection.
            pending.push(r.catch(() => undefined));
          }
        } catch {
          /* one faulty teardown never strands the remaining handles */
        }
      }
      if (pending.length > 0) return Promise.all(pending).then(() => undefined);
      return undefined;
    },
  };
}

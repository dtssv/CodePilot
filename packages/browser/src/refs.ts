/** Ref allocation and resolution for one tab. A ref (`e<number>`) names a
 * snapshot node within exactly one generation; numbers are never reused, so a
 * model holding `e3` can never silently hit a different element after the
 * document changes — resolution either matches the generation or fails. */

export interface RefNode {
  role: string;
  name: string;
  tag: string;
  /** Backend-opaque locator token the backend uses to find the element again
   * within the same generation. */
  backendKey: string;
  frame?: "main";
  box?: { x: number; y: number; width: number; height: number };
  inputType?: string;
  autocomplete?: string;
  submitsForm?: boolean;
}

export interface RefRecord extends RefNode {
  ref: string;
  generation: number;
}

export type RefResolution = { ok: true; record: RefRecord } | { ok: false; error: "stale_ref" | "no_such_ref" };

export class RefTable {
  private counter = 0;
  private readonly records = new Map<string, RefRecord>();

  /** Allocate refs for the nodes of one snapshot. Refs from earlier
   * generations stay known so they resolve as stale rather than unknown. */
  assign(generation: number, nodes: RefNode[]): RefRecord[] {
    return nodes.map((node) => {
      this.counter += 1;
      const record: RefRecord = {
        ...node,
        ref: `e${this.counter}`,
        generation,
      };
      this.records.set(record.ref, record);
      return record;
    });
  }

  resolve(ref: string, currentGeneration: number): RefResolution {
    const record = this.records.get(ref);
    if (!record) return { ok: false, error: "no_such_ref" };
    if (record.generation !== currentGeneration) return { ok: false, error: "stale_ref" };
    return { ok: true, record };
  }
}

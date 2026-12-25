import type { LeftLook } from "../app/left-tree.js";
import type { Clock } from "../infrastructure/clock.js";
import { treeKeyOf } from "../infrastructure/in-memory-database.js";
import type { Turn } from "../turns/index.js";
import { minutes, type Milliseconds } from "../units/index.js";

/**
 * How long a tree with work waits for an instance that may move it before it is held (#1665): several sweeps of a healthy worker,
 * and the restart of a canary's only pod. A hold is lifted by the hold policy as soon as such an instance is back.
 */
export const LEFT_GRACE: Milliseconds = minutes(2);

const keyOf = ({ tenantId, runId, id }: Turn): string => treeKeyOf(tenantId, runId ?? id);

/** The trees this instance found with work and could not move, and since when nobody else was seen to move them either. */
export class LeftTrees {
  readonly #since = new Map<string, { readonly first: number; readonly last: number }>();

  constructor(private readonly clock: Pick<Clock, "now">) {}

  /** `look` at the tree, told whether its wait is over; the wait begins again whenever an instance moves it. */
  async looked(record: Turn, look: (isDue: boolean) => Promise<LeftLook>): Promise<void> {
    const now = this.clock.now().getTime();
    this.#forgetOld(now);
    const key = keyOf(record);
    const first = this.#since.get(key)?.first ?? now;
    const found = await look(now - first >= LEFT_GRACE);
    if (found === "free") this.#since.set(key, { first, last: now });
    else this.#since.delete(key);
  }

  /** Somebody may move the tree: a wait begins again when nobody can. */
  forget(record: Turn): void {
    this.#since.delete(keyOf(record));
  }

  /** A tree not looked at for a while was moved or ended by another: its wait is no longer the one that is counted. */
  #forgetOld(now: number): void {
    for (const [key, { last }] of this.#since)
      if (now - last >= LEFT_GRACE) this.#since.delete(key);
  }
}
